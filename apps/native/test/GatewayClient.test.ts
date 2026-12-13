import { describe, expect, it } from "@effect/vitest"
import { type Agent, AudioChunk, GatewayEvent, SessionId, SttResult } from "@swa/protocol"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import { Socket } from "effect/socket"
import { DEMO_AGENTS } from "../src/machine/VoiceMachine.ts"
import {
  combineMicResults,
  type EnvConnectionState,
  GatewayClient,
  type GatewayStatus,
  micResultOf
} from "../src/services/GatewayClient.ts"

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
const encodeChunk = Schema.encodeSync(Schema.toCodecJson(AudioChunk))
const workAgents: ReadonlyArray<Agent> = DEMO_AGENTS.filter((a) => a.environment === "work")
const personalAgents: ReadonlyArray<Agent> = DEMO_AGENTS.filter((a) => a.environment === "personal")

/** What a gateway answers a closed utterance with: transcription results, or a routing failure. */
type MicAnswer = ReadonlyArray<Record<string, unknown>> | { readonly fail: string }

/** A gateway pair that answers the RPCs the app sends. */
const rpcServer = (options: {
  /** Each gateway's answer to `CloseMic` (default: nothing heard). */
  readonly answers?: Partial<Record<"personal" | "work", MicAnswer>>
  /** Gateways from before `SetPresence`: they reject it as an unknown request. */
  readonly withoutPresence?: boolean
  /** Gateways from before `Speak` streamed (they die on it). */
  readonly withoutSpeak?: boolean
  /** Gateways whose socket stays open (pings answered) but who answer no request. */
  readonly stalled?: ReadonlyArray<"personal" | "work">
} = {}) => {
  const server = new FakeServer()
  server.accept = true
  /** Changeable while the test runs. */
  const stalled = new Set(options.stalled ?? [])
  /** Each socket's open `OpenMic` stream request ids, by session. */
  const openMics = new Map<FakeSocket, Map<string, string>>()
  server.rpc = (socket, message) => {
    if (message._tag === "Ping") return socket.deliver({ _tag: "Pong" })
    if (message._tag !== "Request") return
    const environment = socket.url === WORK ? "work" : "personal"
    if (stalled.has(environment) && message.tag !== "SubscribeEvents") return
    const exit = (value: unknown) =>
      socket.deliver({ _tag: "Exit", requestId: message.id, exit: { _tag: "Success", value } })
    const die = (requestId: string, defect: string) =>
      socket.deliver({ _tag: "Exit", requestId, exit: { _tag: "Failure", cause: [{ _tag: "Die", defect }] } })
    switch (message.tag) {
      case "SubscribeEvents":
        return socket.deliver({
          _tag: "Chunk",
          requestId: message.id,
          values: [
            encodeEvent({ _tag: "AgentsSnapshot", environment, agents: environment === "work" ? workAgents : personalAgents })
          ]
        })
      case "OpenMic": {
        // A stream that stays open until CloseMic.
        const mine = openMics.get(socket) ?? new Map<string, string>()
        mine.set(message.payload.sessionId, message.id)
        return void openMics.set(socket, mine)
      }
      case "CloseMic": {
        const answer = options.answers?.[environment] ?? [{ text: "", partial: false, durationMs: 0 }]
        const streamId = openMics.get(socket)?.get(message.payload.sessionId)
        if ("fail" in answer) return die(message.id, answer.fail)
        if (streamId !== undefined) {
          socket.deliver({ _tag: "Chunk", requestId: streamId, values: answer })
          socket.deliver({ _tag: "Exit", requestId: streamId, exit: { _tag: "Success", value: null } })
        }
        return exit(null)
      }
      case "SetPresence":
        return options.withoutPresence === true
          ? die(message.id, "Unknown request tag: SetPresence")
          : exit({ presence: message.payload.presence })
      case "SetHandsFree":
        return exit({ handsFree: message.payload.enabled })
      case "PushAudio":
        return exit(null)
      case "ListAgents":
        return exit([])
      case "Speak": {
        if (options.withoutSpeak === true) return die(message.id, "Unknown request tag: Speak")
        const chunk = (seq: number) =>
          encodeChunk(new AudioChunk({ seq, pcm16: new Uint8Array(480), sampleRate: 24_000, final: false }))
        socket.deliver({ _tag: "Chunk", requestId: message.id, values: [chunk(0), chunk(1)] })
        return socket.deliver({ _tag: "Exit", requestId: message.id, exit: { _tag: "Success", value: null } })
      }
    }
  }
  return server
}

const makeClient = (server: FakeServer) =>
  GatewayClient.makeLive({
    retryBase: "20 millis",
    retryMax: "60 millis",
    openTimeout: "1 second",
    outcomeGrace: "300 millis",
    resyncTimeout: "300 millis",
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
    yield* eventually("both subscribed", () =>
      server.open(PERSONAL)[0]?.requests("SubscribeEvents").length === 1 &&
      server.open(WORK)[0]?.requests("SubscribeEvents").length === 1)
    // Let the snapshots arrive (they carry each gateway's agents, the other's peers).
    yield* Effect.sleep("30 millis")
  })

/** Sends one utterance through the client and returns its outcome. */
const utterance = (client: GatewayClient["Service"], id: string) =>
  Effect.gen(function*() {
    const sessionId = SessionId.make(id)
    const mic = yield* client.openMic({ sessionId, attention: { personal: "ambient", work: "followUp" } })
    yield* client.pushAudio({ sessionId, chunk: new AudioChunk({ seq: 0, pcm16: new Uint8Array(640), sampleRate: 16_000, final: false }) })
    yield* client.closeMic({ sessionId })
    return yield* mic.outcome.pipe(Effect.timeout("2 seconds"))
  }).pipe(Effect.scoped)

const heardBy = (text: string) => [{ text, partial: false, durationMs: 5 }]
const leftAlone = [{ text: "", partial: false, durationMs: 5, handled: false, ignoredReason: "not_addressed" }]

describe("GatewayClient (live, RPC over a fake WebSocket)", () => {
  it.live("sends every utterance to every gateway with its attention, the primary, and the other's agents as peers", () =>
    Effect.gen(function*() {
      const server = rpcServer({ answers: { work: heardBy("George, rebase onto main"), personal: leftAlone } })
      const client = yield* makeClient(server)
      yield* connectBoth(client, server)
      const outcome = yield* utterance(client, "sess-1")
      expect(outcome).toEqual({ _tag: "Heard", environment: "work", text: "George, rebase onto main" })

      const personal = server.open(PERSONAL)[0]!.requests("OpenMic")[0].payload
      const work = server.open(WORK)[0]!.requests("OpenMic")[0].payload
      expect(personal).toMatchObject({ sessionId: "sess-1", handsFree: true, attention: "ambient", primary: true })
      expect(work).toMatchObject({ sessionId: "sess-1", handsFree: true, attention: "followUp", primary: false })
      expect(personal.clientId).toMatch(/-personal$/)
      expect(work.clientId).toMatch(/-work$/)
      // Each gateway hears about the other's agents, never its own.
      expect(personal.peers.map((p: any) => p.name).sort()).toEqual(workAgents.map((a) => a.persona.name).sort())
      expect(work.peers.map((p: any) => p.name).sort()).toEqual(personalAgents.map((a) => a.persona.name).sort())
      expect(personal.peers.find((p: any) => p.name === "George")).toMatchObject({
        environment: "work",
        status: "waiting",
        pendingSummary: workAgents.find((a) => a.persona.name === "George")!.pending!.summary,
        task: "refactor the auth sessions"
      })
      // The audio and the close went to both.
      for (const url of [PERSONAL, WORK]) {
        expect(server.open(url)[0]!.requests("PushAudio")).toHaveLength(1)
        expect(server.open(url)[0]!.requests("CloseMic")).toHaveLength(1)
      }
    }).pipe(Effect.scoped))

  it.live("Ignored when every gateway left it alone, NothingHeard when nobody heard words", () =>
    Effect.gen(function*() {
      const ignored = rpcServer({ answers: { personal: leftAlone, work: leftAlone } })
      const a = yield* makeClient(ignored)
      yield* connectBoth(a, ignored)
      expect(yield* utterance(a, "sess-a")).toEqual({ _tag: "Ignored" })

      const silent = rpcServer()
      const b = yield* makeClient(silent)
      yield* connectBoth(b, silent)
      expect(yield* utterance(b, "sess-b")).toEqual({ _tag: "NothingHeard", reason: null })
    }).pipe(Effect.scoped))

  it.live("one gateway failing doesn't break the other; Failed only when every gateway failed", () =>
    Effect.gen(function*() {
      const oneDown = rpcServer({
        answers: { personal: { fail: "routing failed: the host thread is busy" }, work: heardBy("Michael, status") }
      })
      const a = yield* makeClient(oneDown)
      yield* connectBoth(a, oneDown)
      expect(yield* utterance(a, "sess-a")).toEqual({ _tag: "Heard", environment: "work", text: "Michael, status" })

      const bothDown = rpcServer({ answers: { personal: { fail: "routing failed" }, work: { fail: "routing failed" } } })
      const b = yield* makeClient(bothDown)
      yield* connectBoth(b, bothDown)
      const failed = yield* utterance(b, "sess-b")
      expect(failed._tag).toBe("Failed")
      expect(failed._tag === "Failed" && failed.reason).toContain("routing failed")
    }).pipe(Effect.scoped))

  it.live("a gateway that is down is left out; with none connected, openMic fails", () =>
    Effect.gen(function*() {
      const server = rpcServer({ answers: { personal: heardBy("Nova, status") } })
      const client = yield* makeClient(server)
      yield* connectBoth(client, server)
      server.accept = false
      server.open(WORK)[0]!.drop()
      yield* awaitStatus(client, "work down", (s) => is("Failed")(s.work) && is("Connected")(s.personal))
      expect(yield* utterance(client, "sess-1")).toEqual({ _tag: "Heard", environment: "personal", text: "Nova, status" })
      expect(server.open(PERSONAL)[0]!.requests("OpenMic")[0].payload.primary).toBe(true)

      yield* client.configure({})
      const error = yield* Effect.flip(
        client.openMic({ sessionId: SessionId.make("sess-2"), attention: { personal: "ambient", work: "ambient" } }).pipe(
          Effect.scoped
        )
      )
      expect(error.reason).toBe("No gateway connected")
    }).pipe(Effect.scoped))

  it.live("a gateway that stops answering holds back neither the other's audio nor the outcome", () =>
    Effect.gen(function*() {
      const server = rpcServer({ answers: { work: leftAlone }, stalled: ["personal"] })
      const client = yield* makeClient(server)
      yield* connectBoth(client, server)
      // Personal still looks connected, but answers nothing: Work gets the audio and the close
      // at once, and the outcome comes a short grace after Work's answer.
      const outcome = yield* utterance(client, "sess-1")
      expect(outcome).toEqual({ _tag: "Ignored" })
      expect(server.open(WORK)[0]!.requests("PushAudio")).toHaveLength(1)
      expect(server.open(WORK)[0]!.requests("CloseMic")).toHaveLength(1)
    }).pipe(Effect.scoped))

  it.live("back in the foreground, only the gateway that doesn't answer reconnects", () =>
    Effect.gen(function*() {
      const server = rpcServer({ stalled: ["work"] })
      const client = yield* makeClient(server)
      yield* connectBoth(client, server)
      const personal = server.open(PERSONAL)[0]!
      const work = server.open(WORK)[0]!
      yield* client.resync
      yield* eventually("work reconnected", () => server.open(WORK)[0] !== undefined && server.open(WORK)[0] !== work)
      expect(work.closedByClient).toBe(true)
      // Personal answered: its connection, and whatever it carries, goes on.
      expect(personal.closedByClient).toBe(false)
      expect(server.open(PERSONAL)).toEqual([personal])
      yield* awaitStatus(client, "both connected again", (s) => is("Connected")(s.personal) && is("Connected")(s.work))
    }).pipe(Effect.scoped))

  it.live("pushes presence to every gateway and again whenever one resubscribes", () =>
    Effect.gen(function*() {
      const server = rpcServer()
      const client = yield* makeClient(server)
      yield* connectBoth(client, server)
      yield* client.setPresence("muted")
      yield* eventually("presence on both", () =>
        server.open(PERSONAL)[0]!.requests("SetPresence").length === 1 &&
        server.open(WORK)[0]!.requests("SetPresence").length === 1)
      expect(server.open(WORK)[0]!.requests("SetPresence")[0].payload).toMatchObject({ presence: "muted" })
      expect(server.open(WORK)[0]!.requests("SetPresence")[0].payload.clientId).toMatch(/-work$/)

      // The connection drops and comes back: the new subscription hears the presence again.
      const before = server.open(PERSONAL)[0]!
      before.drop()
      yield* eventually("personal back with presence", () => {
        const now = server.open(PERSONAL)[0]
        return now !== undefined && now !== before && now.requests("SetPresence").length === 1
      })
      expect(server.open(PERSONAL)[0]!.requests("SetPresence")[0].payload.presence).toBe("muted")
      expect(server.open(PERSONAL)[0]!.requests("SetHandsFree")).toHaveLength(0)
    }).pipe(Effect.scoped))

  it.live("speak asks one gateway to say a line and streams its audio back", () =>
    Effect.gen(function*() {
      const server = rpcServer()
      const client = yield* makeClient(server)
      yield* connectBoth(client, server)
      const line = { voice: "af_nova", lang: "en-us", text: "I can't hear you." } as const
      const chunks = yield* client.speak({ environment: "work", ...line }).pipe(Stream.runCollect)
      expect(Array.from(chunks).map((c) => [c.seq, c.sampleRate, c.pcm16.byteLength])).toEqual([
        [0, 24_000, 480],
        [1, 24_000, 480]
      ])
      expect(server.open(WORK)[0]!.requests("Speak").map((r) => r.payload)).toEqual([line])
      expect(server.open(PERSONAL)[0]!.requests("Speak")).toHaveLength(0)

      // Not connected, or a gateway that can't: a typed failure, never a defect.
      yield* client.configure({ personalUrl: PERSONAL })
      const missing = yield* Effect.flip(client.speak({ environment: "work", ...line }).pipe(Stream.runDrain))
      expect(missing.reason).toBe("No gateway connected")

      const old = rpcServer({ withoutSpeak: true })
      const oldClient = yield* makeClient(old)
      yield* connectBoth(oldClient, old)
      const refused = yield* Effect.flip(oldClient.speak({ environment: "personal", ...line }).pipe(Stream.runDrain))
      expect(refused.rpc).toBe("Speak")
      expect(refused.reason).toContain("Unknown request tag")
    }).pipe(Effect.scoped))

  it.live("falls back to SetHandsFree on a gateway without SetPresence", () =>
    Effect.gen(function*() {
      const server = rpcServer({ withoutPresence: true })
      const client = yield* makeClient(server)
      yield* connectBoth(client, server)
      yield* client.setPresence("muted")
      yield* client.setPresence("live")
      yield* eventually("hands-free fallback", () => server.open(PERSONAL)[0]!.requests("SetHandsFree").length === 2)
      expect(server.open(PERSONAL)[0]!.requests("SetHandsFree").map((r) => r.payload.enabled)).toEqual([false, true])
    }).pipe(Effect.scoped))
})

describe("mic results", () => {
  it("a gateway's answer: handled words, words left alone, or nothing", () => {
    expect(micResultOf("work", [new SttResult({ text: "George, stop", partial: false, durationMs: 1 })])).toEqual({
      _tag: "Heard",
      environment: "work",
      text: "George, stop"
    })
    expect(micResultOf("work", [new SttResult({ text: "", partial: false, durationMs: 1, handled: false })])).toEqual({
      _tag: "Ignored"
    })
    expect(micResultOf("work", [])).toEqual({ _tag: "NothingHeard", reason: null })
  })

  it("combines answers: failures count only when every gateway failed", () => {
    expect(combineMicResults([{ _tag: "Failed", reason: "down" }, { _tag: "Ignored" }])).toEqual({ _tag: "Ignored" })
    expect(combineMicResults([{ _tag: "Failed", reason: "down" }, { _tag: "NothingHeard", reason: null }])).toEqual({
      _tag: "NothingHeard",
      reason: null
    })
    expect(combineMicResults([{ _tag: "Ignored" }, { _tag: "NothingHeard", reason: null }])).toEqual({ _tag: "Ignored" })
    expect(combineMicResults([{ _tag: "Failed", reason: "a" }, { _tag: "Failed", reason: "b" }])).toEqual({
      _tag: "Failed",
      reason: "a"
    })
  })
})
