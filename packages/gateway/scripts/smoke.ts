/**
 * End-to-end smoke test against a running gateway, driving it the way the app does.
 *
 *   bun scripts/smoke.ts --url ws://127.0.0.1:8787/rpc [--pcm utterance.pcm --agent <threadId>]
 *
 * Without --pcm it only lists agents and synthesizes one sentence.
 * With --pcm (16 kHz s16le mono) it opens a mic session focused on --agent,
 * streams the audio, and prints the transcript and the events that follow.
 * Always pass --agent with --pcm: an unfocused utterance goes through the Host,
 * which can act on any thread.
 */
import { AgentId, AudioChunk, GatewayRpcs, SessionId } from "@swa/protocol"
import { Effect, Fiber, Layer, Stream } from "effect"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"
import { readFileSync } from "node:fs"

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const url = arg("url") ?? "ws://127.0.0.1:8787/rpc"
const pcmPath = arg("pcm")
const agent = arg("agent")
const t0 = Date.now()
const log = (msg: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(2)}s] ${msg}`)

const ProtocolLive = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(Socket.layerWebSocket(url)),
  Layer.provide(Socket.layerWebSocketConstructorGlobal),
  Layer.provide(RpcSerialization.layerNdjson)
)

const program = Effect.gen(function*() {
  const client = yield* RpcClient.make(GatewayRpcs)

  const agents = yield* client.ListAgents()
  log(`ListAgents: ${agents.length} agents`)
  for (const a of agents.slice(0, 8)) log(`  ${a.persona.name.padEnd(8)} ${a.status.padEnd(10)} ${a.title}`)

  let bytes = 0
  let firstChunkAt: number | undefined
  yield* client.Speak({ voice: "af_heart", lang: "en-us", text: "Hello from the gateway. Text to speech is working." }).pipe(
    Stream.runForEach((c) =>
      Effect.sync(() => {
        firstChunkAt ??= Date.now()
        bytes += c.pcm16.byteLength
      })
    )
  )
  log(`Speak: ${bytes} bytes PCM (${(bytes / 2 / 24000).toFixed(1)}s at 24 kHz)`)

  if (!pcmPath) return
  if (!agent) return yield* Effect.die("--pcm requires --agent so the Host is not involved")

  const events = yield* client.SubscribeEvents({ clientId: "smoke" }).pipe(
    Stream.runForEach((e) =>
      Effect.sync(() => {
        if (e._tag === "AgentsSnapshot") return
        const { _tag, ...rest } = e as { _tag: string } & Record<string, unknown>
        const brief = JSON.stringify(rest, (_k, v) => (v instanceof Uint8Array ? `<${v.byteLength} bytes>` : v))
        log(`event ${_tag} ${brief.slice(0, 220)}`)
      })
    ),
    Effect.forkDetach
  )

  const sessionId = SessionId.make(crypto.randomUUID())
  const pcm = readFileSync(pcmPath)
  const results = yield* client.OpenMic({ sessionId, focusAgentId: AgentId.make(agent), handsFree: false }).pipe(
    Stream.runForEach((r) => Effect.sync(() => log(`stt ${r.partial ? "partial" : "final"}: "${r.text}" (${r.durationMs}ms)`))),
    Effect.forkDetach
  )
  yield* Effect.sleep("300 millis")

  const frame = 16000 * 2 * 0.1 // 100 ms frames
  let seq = 0
  for (let off = 0; off < pcm.byteLength; off += frame) {
    const slice = new Uint8Array(pcm.subarray(off, Math.min(off + frame, pcm.byteLength)))
    yield* client.PushAudio({
      sessionId,
      chunk: new AudioChunk({ seq: seq++, pcm16: slice, sampleRate: 16000, final: off + frame >= pcm.byteLength })
    })
  }
  log(`pushed ${seq} frames; closing mic`)
  yield* client.CloseMic({ sessionId })
  log("CloseMic returned")
  yield* Fiber.join(results)
  yield* Effect.sleep("45 seconds")
  yield* Fiber.interrupt(events)
})

program.pipe(Effect.scoped, Effect.provide(ProtocolLive), Effect.runPromise).then(
  () => process.exit(0),
  (e) => {
    console.error(e)
    process.exit(1)
  }
)
