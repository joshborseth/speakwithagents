import { describe, expect, it } from "@effect/vitest"
import { type Agent, AgentId, GatewayEvent, SessionId } from "@swa/protocol"
import { Effect, Exit, Layer, Option, Schema, Scope, Stream } from "effect"
import { Socket } from "effect/socket"
import { DEMO_AGENTS } from "../src/machine/VoiceMachine.ts"
import { type EnvConnectionState, GatewayClient, type GatewayStatus } from "../src/services/GatewayClient.ts"

const PERSONAL = "wss://personal-gateway.example/rpc?token=personal-secret-1234"
const WORK = "wss://work-gateway.example/rpc?token=work-secret-5678"

type Listener = (event: any) => void

/** A gateway that rejects or accepts each WebSocket handshake, like a token check on /rpc. */
class FakeServer {
  accept = false
  readonly sockets: Array<FakeSocket> = []
  /** Answers RPC frames when set (NDJSON, as the client sends them). */
  rpc: ((socket: FakeSocket, message: any) => void) | undefined = undefined
  open(url: string) {
    return this.sockets.filter((s) => s.url === url && s.readyState === 1)
  }
}

class FakeSocket implements Socket.WebSocketLike {
  readyState = 0
  closedByClient = false
  readonly sent: Array<unknown> = []
  private readonly listeners = new Map<string, Array<{ fn: Listener; once: boolean }>>()

  readonly url: string
  private readonly server: FakeServer

  constructor(url: string, server: FakeServer) {
    this.url = url
    this.server = server
    server.sockets.push(this)
    const accept = server.accept
    setTimeout(() => (accept ? this.handshakeOk() : this.handshakeRejected()), 2)
  }

  addEventListener(type: string, fn: Listener, options?: { readonly once?: boolean }) {
    const list = this.listeners.get(type) ?? []
    list.push({ fn, once: options?.once === true })
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, fn: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l.fn !== fn))
  }

  private emit(type: string, event: unknown) {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(type, list.filter((l) => !l.once))
    for (const l of list) l.fn(event)
  }

  handshakeOk() {
    if (this.readyState !== 0) return
    this.readyState = 1
    this.emit("open", {})
  }

  handshakeRejected() {
    if (this.readyState !== 0) return
    this.readyState = 3
    this.emit("error", { message: `Expected HTTP 101 response but was '401 Unauthorized' (${this.url})` })
    this.emit("close", { code: 1006, reason: "" })
  }

  /** The network drops an open connection. */
  drop() {
    this.readyState = 3
    this.emit("close", { code: 1006, reason: "" })
  }

  close() {
    this.closedByClient = true
    this.readyState = 3
  }

  send(data: unknown) {
    this.sent.push(data)
    const rpc = this.server.rpc
    if (rpc === undefined) return
    const text = typeof data === "string" ? data : new TextDecoder().decode(data as Uint8Array)
    for (const line of text.split("\n")) {
      if (line.trim().length > 0) rpc(this, JSON.parse(line))
    }
  }

  /** A frame from the gateway. */
  deliver(message: unknown) {
    setTimeout(() => this.emit("message", { data: JSON.stringify(message) + "\n" }), 0)
  }

  /** The RPC requests this socket carried, by tag. */
  requests(tag: string): Array<any> {
    return this.sent
      .flatMap((data) => String(data).split("\n"))
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line))
      .filter((m) => m._tag === "Request" && m.tag === tag)
  }
}

const awaitStatus = (
  client: GatewayClient["Service"],
  label: string,
  predicate: (status: GatewayStatus) => boolean
) =>
  client.status.pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
    Effect.timeoutOrElse({
      duration: "3 seconds",
      orElse: () =>
        client.currentStatus.pipe(
          Effect.flatMap((s) => Effect.die(new Error(`timed out waiting for ${label}; status ${JSON.stringify(s)}`)))
        )
    })
  )

const is = (tag: EnvConnectionState["_tag"]) => (state: EnvConnectionState) => state._tag === tag

describe("GatewayClient (live, fake WebSocket)", () => {
  it.live("reports a rejected handshake, retries with backoff, connects, reconnects after a drop, and switches URLs", () =>
    Effect.gen(function*() {
      const server = new FakeServer()
      const client = yield* GatewayClient.makeLive({
        retryBase: "20 millis",
        retryMax: "60 millis",
        openTimeout: "1 second",
        webSocketConstructor: Layer.succeed(Socket.WebSocketConstructor, (url) => new FakeSocket(url, server))
      })

      expect(yield* client.currentStatus).toEqual({ personal: { _tag: "NotSet" }, work: { _tag: "NotSet" } })

      yield* client.configure({ personalUrl: PERSONAL })
      expect((yield* client.currentStatus).personal._tag).toBe("Connecting")

      // The gateway refuses the token: Failed with the reason (token redacted), still retrying.
      const failed = yield* awaitStatus(client, "a second failed attempt", (s) =>
        s.personal._tag === "Failed" && s.personal.attempt >= 2)
      expect(failed.work._tag).toBe("NotSet")
      const reason = failed.personal._tag === "Failed" ? failed.personal.reason : ""
      expect(reason).toBe("Token refused. Paste the pairing URL again")
      expect(reason).not.toContain("personal-secret")
      expect(server.sockets.length).toBeGreaterThanOrEqual(2)

      // The gateway starts accepting: the next retry connects.
      server.accept = true
      yield* awaitStatus(client, "personal connected", (s) => is("Connected")(s.personal))

      // The connection drops: the state says so, then the client reconnects on its own.
      server.open(PERSONAL)[0]!.drop()
      const lost = yield* awaitStatus(client, "personal lost", (s) => is("Failed")(s.personal))
      expect(lost.personal._tag === "Failed" && lost.personal.reason).toBe("Connection lost")
      yield* awaitStatus(client, "personal reconnected", (s) => is("Connected")(s.personal))
      expect(server.open(PERSONAL).length).toBe(1)

      // Switch to the work gateway at runtime: the personal socket closes.
      yield* client.configure({ workUrl: WORK })
      expect((yield* client.currentStatus).personal._tag).toBe("NotSet")
      yield* awaitStatus(client, "work connected", (s) => is("Connected")(s.work) && is("NotSet")(s.personal))
      expect(server.sockets.filter((s) => s.url === PERSONAL).every((s) => s.readyState === 3)).toBe(true)

      // An empty config disconnects everything.
      yield* client.configure({})
      expect(yield* client.currentStatus).toEqual({ personal: { _tag: "NotSet" }, work: { _tag: "NotSet" } })
      expect(server.sockets.every((s) => s.readyState === 3)).toBe(true)
    }).pipe(Effect.scoped))
})

const encodeEvent = Schema.encodeSync(GatewayEvent)
const GEORGE = AgentId.make("agent-george")
const workAgents: ReadonlyArray<Agent> = DEMO_AGENTS.filter((a) => a.environment === "work")
const personalAgents: ReadonlyArray<Agent> = DEMO_AGENTS.filter((a) => a.environment === "personal")

/** A gateway pair that answers the RPCs the app sends. */
const rpcServer = (options: { readonly closeMicDefect?: string } = {}) => {
  const server = new FakeServer()
  server.accept = true
  server.rpc = (socket, message) => {
    if (message._tag === "Ping") return socket.deliver({ _tag: "Pong" })
    if (message._tag !== "Request") return
    const exit = (value: unknown) =>
      socket.deliver({ _tag: "Exit", requestId: message.id, exit: { _tag: "Success", value } })
    switch (message.tag) {
      case "SubscribeEvents": {
        const environment = socket.url === WORK ? "work" : "personal"
        const agents = environment === "work" ? workAgents : personalAgents
        return socket.deliver({
          _tag: "Chunk",
          requestId: message.id,
          values: [encodeEvent({ _tag: "AgentsSnapshot", environment, agents })]
        })
      }
      case "OpenMic":
        return // a stream that stays open until CloseMic
      case "CloseMic":
        return options.closeMicDefect === undefined
          ? exit(null)
          : socket.deliver({
            _tag: "Exit",
            requestId: message.id,
            exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: options.closeMicDefect }] }
          })
      case "Interrupt":
        return exit({ interrupted: true, receipt: null })
      case "RequestMore":
      case "HearWaiting":
        return exit({ accepted: true })
      case "SetHandsFree":
        return exit({ handsFree: message.payload.enabled })
      case "ListAgents":
        return exit([])
    }
  }
  return server
}

const makeClient = (server: FakeServer) =>
  GatewayClient.makeLive({
    retryBase: "20 millis",
    retryMax: "60 millis",
    openTimeout: "1 second",
    webSocketConstructor: Layer.succeed(Socket.WebSocketConstructor, (url) => new FakeSocket(url, server))
  })

/** Waits until `check` holds, polling the real clock (the fake sockets answer on timers). */
const eventually = (label: string, check: () => boolean) =>
  Effect.gen(function*() {
    for (let i = 0; i < 200; i++) {
      if (check()) return
      yield* Effect.sleep("10 millis")
    }
    return yield* Effect.die(new Error(`timed out waiting for ${label}`))
  })

const connectBoth = (client: GatewayClient["Service"], server: FakeServer) =>
  Effect.gen(function*() {
    yield* client.configure({ personalUrl: PERSONAL, workUrl: WORK })
    yield* awaitStatus(client, "both connected", (s) => is("Connected")(s.personal) && is("Connected")(s.work))
    // The snapshots index each agent's gateway.
    yield* eventually("both subscribed", () =>
      server.open(PERSONAL)[0]?.requests("SubscribeEvents").length === 1 &&
      server.open(WORK)[0]?.requests("SubscribeEvents").length === 1)
    yield* Effect.sleep("30 millis")
  })

describe("GatewayClient (live, RPC over a fake WebSocket)", () => {
  it.live("a barge-in's Interrupt skips the gateway holding the new mic session", () =>
    Effect.gen(function*() {
      const server = rpcServer()
      const client = yield* makeClient(server)
      yield* connectBoth(client, server)
      const scope = yield* Scope.make()
      const sessionId = SessionId.make("sess-barge")
      // Focused on George: the session goes to the work gateway.
      yield* client.openMic({ sessionId, focusAgentId: GEORGE, handsFree: true }).pipe(Scope.provide(scope))
      yield* eventually("OpenMic on work", () => server.open(WORK)[0]!.requests("OpenMic").length === 1)

      yield* client.interrupt({ agentId: GEORGE, interruptThread: false, exceptMicSession: sessionId })
      // Work got OpenMic (its own barge-in) and no Interrupt, which would mark the session's reply stale.
      expect(server.open(WORK)[0]!.requests("Interrupt")).toHaveLength(0)
      expect(server.open(PERSONAL)[0]!.requests("Interrupt")).toHaveLength(1)
      expect(server.open(PERSONAL)[0]!.requests("OpenMic")).toHaveLength(0)

      // Without a session to spare, every gateway is told.
      yield* client.interrupt({ agentId: GEORGE, interruptThread: false })
      expect(server.open(WORK)[0]!.requests("Interrupt")).toHaveLength(1)
      yield* Scope.close(scope, Exit.void)
    }).pipe(Effect.scoped))

  it.live("a call for an agent whose gateway is down fails instead of going to the other gateway", () =>
    Effect.gen(function*() {
      const server = rpcServer()
      const client = yield* makeClient(server)
      yield* connectBoth(client, server)
      // Work drops and can't come back.
      server.accept = false
      server.open(WORK)[0]!.drop()
      yield* awaitStatus(client, "work down", (s) => is("Failed")(s.work) && is("Connected")(s.personal))

      const more = yield* Effect.flip(client.requestMore(GEORGE))
      expect(more.reason).toBe("The Work gateway is offline")
      const opened = yield* Effect.flip(
        client.openMic({ sessionId: SessionId.make("sess-x"), focusAgentId: GEORGE, handsFree: false }).pipe(Effect.scoped)
      )
      expect(opened.reason).toBe("The Work gateway is offline")
      // Nothing about George went to the personal gateway, which doesn't know him.
      const personal = server.open(PERSONAL)[0]!
      expect(personal.requests("RequestMore")).toHaveLength(0)
      expect(personal.requests("OpenMic")).toHaveLength(0)
      // A call that names no agent still goes to a connected gateway.
      yield* client.requestMore(null)
      expect(personal.requests("RequestMore")).toHaveLength(1)
    }).pipe(Effect.scoped))

  it.live("a routing failure inside CloseMic reaches the caller", () =>
    Effect.gen(function*() {
      const server = rpcServer({ closeMicDefect: "routing failed: the host thread is busy" })
      const client = yield* makeClient(server)
      yield* client.configure({ personalUrl: PERSONAL })
      yield* awaitStatus(client, "personal connected", (s) => is("Connected")(s.personal))
      const sessionId = SessionId.make("sess-route")
      yield* client.openMic({ sessionId, focusAgentId: null, handsFree: false }).pipe(Effect.scoped)
      const error = yield* Effect.flip(client.closeMic({ sessionId }))
      expect(error.rpc).toBe("CloseMic")
      expect(error.reason).toContain("routing failed")
    }).pipe(Effect.scoped))
})
