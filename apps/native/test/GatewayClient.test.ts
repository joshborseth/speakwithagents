import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Stream } from "effect"
import { Socket } from "effect/socket"
import { type EnvConnectionState, GatewayClient, type GatewayStatus } from "../src/services/GatewayClient.ts"

const PERSONAL = "wss://personal-gateway.example/rpc?token=personal-secret-1234"
const WORK = "wss://work-gateway.example/rpc?token=work-secret-5678"

type Listener = (event: any) => void

/** A gateway that rejects or accepts each WebSocket handshake, like a token check on /rpc. */
class FakeServer {
  accept = false
  readonly sockets: Array<FakeSocket> = []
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

  constructor(url: string, server: FakeServer) {
    this.url = url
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
