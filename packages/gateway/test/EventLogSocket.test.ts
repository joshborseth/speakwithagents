/**
 * The real `/eventlog` route over a real WebSocket: a demo gateway is started as a child process
 * (the same `bun src/main.ts serve --demo` users run), the hub writes speech through `/rpc`, and
 * a client built from the same layers the app's `SpeechLogSource.layerRemote` uses (in-memory
 * journal, a fresh identity, `EventLogRemote.layerUnencrypted`, the token in the query string)
 * reads it back. The one difference from the app today is the wire format: the route uses
 * `RpcSerialization.layerSchemaBinary()`, because the event-log protocol's `Uint8Array` fields
 * (sign-in challenge, signatures, entry payloads) do not survive NDJSON.
 */
import { BunServices } from "@effect/platform-bun"
import { describe, expect, it } from "@effect/vitest"
import { AudioChunk, Events, type GatewayEvent, GatewayRpcs, SessionId } from "@swa/protocol"
import { Deferred, Effect, Fiber, FileSystem, Layer, Path, Queue, Stream } from "effect"
import { EventJournal, EventLog, EventLogEncryption, EventLogRemote } from "effect/eventlog"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"

type SpeechLine = { readonly _tag: string; readonly id: string }

/** Starts a demo gateway on a free port in the current scope; returns its port and token. */
const startDemoGateway = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "swa-eventlog-socket-" })
  const tokenFile = path.join(dir, "token")
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const handle = yield* spawner.spawn(
    ChildProcess.make("bun", ["src/main.ts", "serve", "--demo", "--port", "0", "--db", path.join(dir, "gateway.sqlite")], {
      cwd: path.resolve(import.meta.dirname, ".."),
      env: { SWA_TOKEN_FILE: tokenFile, SWA_TRACE: "off" },
      extendEnv: true
    })
  )
  const port = yield* Deferred.make<number>()
  yield* handle.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) => {
      const match = /Listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(line)
      return match ? Deferred.succeed(port, Number(match[1])) : Effect.void
    }),
    Effect.forkScoped
  )
  const listening = yield* Deferred.await(port).pipe(Effect.timeout("30 seconds"))
  const token = (yield* fs.readFileString(tokenFile)).trim()
  return { port: listening, token }
})

/** The app's `/rpc` client (NDJSON over WebSocket, token in the query). */
const rpcClient = (url: string) =>
  Effect.gen(function*() {
    // Built in the caller's scope, so the socket stays open after `make` returns.
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(Socket.layerWebSocket(url)),
        Layer.provide(Socket.layerWebSocketConstructorGlobal),
        Layer.provide(RpcSerialization.layerNdjson)
      )
    )
    return yield* RpcClient.make(GatewayRpcs).pipe(Effect.provide(protocol))
  })

/** The app's event-log client layers (`SpeechLogSource.layerRemote`), with binary framing. */
const readSpeechLog = (url: string, until: (lines: ReadonlyArray<SpeechLine>) => boolean) =>
  Effect.gen(function*() {
    const queue = yield* Queue.unbounded<SpeechLine>()
    const offer = (_tag: string, id: string) => Queue.offer(queue, { _tag, id }).pipe(Effect.asVoid)
    const handlers = EventLog.group(Events.SpeechEvents, (h) =>
      h
        .handle("UserSaid", ({ payload }) => offer("UserSaid", payload.id))
        .handle("HostReplied", ({ payload }) => offer("HostReplied", payload.id))
        .handle("AgentSpoke", ({ payload }) => offer("AgentSpoke", payload.id))
        .handle("ActionExecuted", () => Effect.void))
    const protocol = RpcClient.layerProtocolSocket({ pingInterval: "10 seconds", pingTimeout: "15 seconds" }).pipe(
      Layer.provide(Socket.layerWebSocket(url, { openTimeout: "10 seconds" })),
      Layer.provide(Socket.layerWebSocketConstructorGlobal),
      Layer.provide(RpcSerialization.layerSchemaBinary())
    )
    const identity = Layer.effect(EventLog.Identity, EventLog.makeIdentity).pipe(
      Layer.provide(EventLogEncryption.layerSubtle)
    )
    const client = EventLogRemote.layerUnencrypted.pipe(
      Layer.provide(protocol),
      Layer.provideMerge(EventLog.layer(Events.SpeechLog, handlers)),
      Layer.provide(EventJournal.layerMemory),
      Layer.provide(identity)
    )
    yield* Layer.build(client)
    const lines: Array<SpeechLine> = []
    while (!until(lines)) lines.push(yield* Queue.take(queue))
    return lines
  }).pipe(Effect.scoped, Effect.timeout("20 seconds"))

describe("/eventlog over a real WebSocket", () => {
  it.live("an app-style event-log client reads back what the hub wrote, and ListSpeechHistory agrees", () =>
    Effect.gen(function*() {
      const { port, token } = yield* startDemoGateway
      const rpc = yield* rpcClient(`ws://127.0.0.1:${port}/rpc?token=${encodeURIComponent(token)}`)

      // The hub writes UserSaid + HostReplied for one typed utterance (demo Host, no action).
      yield* rpc.SendSpokenText({ text: "What is everyone up to?", focusAgentId: null })

      const lines = yield* readSpeechLog(
        `ws://127.0.0.1:${port}/eventlog?token=${encodeURIComponent(token)}`,
        (seen) => seen.some((l) => l._tag === "UserSaid") && seen.some((l) => l._tag === "HostReplied")
      )
      expect(lines.map((l) => l._tag)).toEqual(["UserSaid", "HostReplied"])

      // The no-WebCrypto path returns the same lines, ids included.
      const history = yield* rpc.ListSpeechHistory({})
      expect(history.map((e) => [e._tag, e.payload.id])).toEqual(lines.map((l) => [l._tag, l.id]))

      // Without the token the event log refuses the connection.
      const refused = yield* readSpeechLog(`ws://127.0.0.1:${port}/eventlog`, () => false).pipe(Effect.exit)
      expect(refused._tag).toBe("Failure")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)), 60_000)
})

describe("/status activity over a real WebSocket", () => {
  it.live("counts what an app did: subscribed with its token, read history, streamed a mic session, got the reply", () =>
    Effect.gen(function*() {
      const { port, token } = yield* startDemoGateway
      const rpc = yield* rpcClient(`ws://127.0.0.1:${port}/rpc?token=${encodeURIComponent(token)}`)
      const clientId = "swa-native-1-personal"
      const events = yield* Queue.unbounded<GatewayEvent>()
      yield* rpc.SubscribeEvents({ clientId }).pipe(Stream.runForEach((e) => Queue.offer(events, e)), Effect.forkScoped)
      const waitFor = (tag: GatewayEvent["_tag"]) =>
        Effect.gen(function*() {
          while ((yield* Queue.take(events))._tag !== tag) {
            // skip
          }
        }).pipe(Effect.timeout("15 seconds"))
      yield* waitFor("AgentsSnapshot")
      yield* rpc.ListSpeechHistory({})

      // One push-to-talk turn, as the app's MicUplink sends it.
      const sessionId = SessionId.make("sess-activity-1")
      const results = yield* rpc.OpenMic({ sessionId, focusAgentId: null, handsFree: false, clientId }, { asQueue: true })
      for (let seq = 0; seq < 3; seq++) {
        yield* rpc.PushAudio({
          sessionId,
          chunk: new AudioChunk({ seq, pcm16: new Uint8Array(6_400), sampleRate: 16_000, final: false })
        })
      }
      const transcript = yield* Effect.forkScoped(Queue.take(results))
      yield* rpc.CloseMic({ sessionId })
      yield* Fiber.join(transcript)
      yield* waitFor("UtteranceAudio")
      yield* waitFor("UtteranceEnded")

      const status = yield* Effect.promise(() =>
        fetch(`http://127.0.0.1:${port}/status`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.json())
      )
      const activity = (status as { activity: any }).activity
      expect(activity.rpcs).toMatchObject({ SubscribeEvents: 1, ListSpeechHistory: 1, OpenMic: 1, PushAudio: 3, CloseMic: 1 })
      expect(activity.mic).toEqual({ opened: 1, closed: 1, chunks: 3, bytes: 19_200, transcribed: 1, empty: 0, ignored: 0 })
      const client = activity.clients[clientId]
      expect(client).toMatchObject({ subscriptions: 1, subscribed: 1, micSessions: 1 })
      expect(client.snapshots).toBeGreaterThanOrEqual(1)
      expect(client.utterances).toBeGreaterThanOrEqual(1)
      expect(client.audioBytes).toBeGreaterThan(0)
      // Counts only: no words, audio or tokens.
      expect(JSON.stringify(status)).not.toContain(token)
      expect(JSON.stringify(status)).not.toContain("George")
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)), 60_000)
})
