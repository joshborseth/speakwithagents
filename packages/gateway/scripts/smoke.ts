/**
 * End-to-end smoke test against a running gateway, driving it the way the app does.
 *
 *   bun scripts/smoke.ts --url ws://127.0.0.1:8787/rpc [--token-file <path>]
 *                        [--pcm utterance.pcm --agent <threadId>] [--text "..." [--agent <threadId>]]
 *                        [--wait <seconds>] [--watch <seconds>]
 *
 * The token comes from --token-file (default ~/.config/speakwithagents/gateway-token) or
 * SWA_GATEWAY_TOKEN; it is never printed. The script first checks that /health is open and that
 * /status and /rpc refuse a missing token, then lists agents (failing on duplicate persona
 * names) and synthesizes one sentence.
 *
 * With --pcm (16 kHz s16le mono) it opens a mic session focused on --agent, streams the audio,
 * and prints the transcript and the events that follow until the agent's spoken reply ends.
 * Always pass --agent with --pcm: an unfocused utterance goes through the Host, which can act
 * on any thread. --text sends typed text instead (unfocused only against a dry-run gateway).
 * --watch only prints live events (agent updates, waiting prompts, spoken audio) for that long.
 */
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { AgentId, AudioChunk, GatewayRpcs, SessionId } from "@swa/protocol"
import { Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const baseUrl = arg("url") ?? "ws://127.0.0.1:8787/rpc"
const pcmPath = arg("pcm")
const text = arg("text")
const agent = arg("agent")
const waitSeconds = Number(arg("wait") ?? 90)
const watchSeconds = arg("watch") ? Number(arg("watch")) : undefined
const tokenFile = arg("token-file") ?? `${homedir()}/.config/speakwithagents/gateway-token`
const token = process.env.SWA_GATEWAY_TOKEN ?? readFileSync(tokenFile, "utf8").trim()
const t0 = Date.now()
const log = (msg: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(2)}s] ${msg}`)

const rpcUrl = new URL(baseUrl)
rpcUrl.searchParams.set("token", token)
const httpBase = new URL(baseUrl.replace(/^ws/, "http"))

const checkAuth = async () => {
  const health = await fetch(new URL("/health", httpBase))
  const statusNoToken = await fetch(new URL("/status", httpBase))
  const statusWithToken = await fetch(new URL("/status", httpBase), { headers: { authorization: `Bearer ${token}` } })
  const rpcNoToken = await fetch(new URL("/rpc", httpBase), {
    headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" }
  })
  log(`auth: /health ${health.status}, /status no token ${statusNoToken.status}, /status token ${statusWithToken.status}, /rpc no token ${rpcNoToken.status}`)
  if (health.status !== 200 || statusNoToken.status !== 401 || statusWithToken.status !== 200 || rpcNoToken.status !== 401) {
    throw new Error("auth check failed")
  }
}

const ProtocolLive = RpcClient.layerProtocolSocket().pipe(
  Layer.provide(Socket.layerWebSocket(rpcUrl.href)),
  Layer.provide(Socket.layerWebSocketConstructorGlobal),
  Layer.provide(RpcSerialization.layerNdjson)
)

const program = Effect.gen(function*() {
  yield* Effect.promise(checkAuth)
  const client = yield* RpcClient.make(GatewayRpcs)

  const agents = yield* client.ListAgents()
  log(`ListAgents: ${agents.length} agents`)
  for (const a of agents) log(`  ${a.persona.name.padEnd(8)} ${a.persona.kokoroVoice.padEnd(12)} ${a.status.padEnd(8)} ${a.title}`)
  const names = agents.map((a) => a.persona.name)
  const dupes = names.filter((n, i) => names.indexOf(n) !== i)
  if (dupes.length > 0) return yield* Effect.die(`duplicate persona names: ${dupes.join(", ")}`)
  log("persona names are unique")

  let bytes = 0
  yield* client.Speak({ voice: "af_heart", lang: "en-us", text: "Hello from the gateway. Text to speech is working." }).pipe(
    Stream.runForEach((c) => Effect.sync(() => void (bytes += c.pcm16.byteLength)))
  )
  log(`Speak: ${bytes} bytes PCM (${(bytes / 2 / 24000).toFixed(1)}s at 24 kHz)`)

  if (!pcmPath && !text && watchSeconds === undefined) return
  if (pcmPath && !agent) return yield* Effect.die("--pcm requires --agent so the Host is not involved")

  // Done when an agent's (or, unfocused, the Host's last) spoken utterance has fully played.
  const done = yield* Deferred.make<void>()
  const audioBytes = new Map<string, number>()
  let agentUtterance: string | undefined
  let hostUtterances = 0
  const events = yield* client.SubscribeEvents({ clientId: "smoke" }).pipe(
    Stream.runForEach((e) =>
      Effect.gen(function*() {
        if (e._tag === "AgentsSnapshot") return
        if (e._tag === "UtteranceAudio") {
          audioBytes.set(e.utteranceId, (audioBytes.get(e.utteranceId) ?? 0) + e.chunk.pcm16.byteLength)
          return
        }
        if (e._tag === "UtteranceStarted") {
          if (e.speaker === "agent") agentUtterance = e.utteranceId
          else hostUtterances++
          log(`event UtteranceStarted ${e.speaker} ${e.agentName}: "${e.text}"`)
          return
        }
        if (e._tag === "UtteranceEnded") {
          const b = audioBytes.get(e.utteranceId) ?? 0
          log(`event UtteranceEnded (${b} bytes, ${(b / 2 / 24000).toFixed(1)}s audio)`)
          if (e.utteranceId === agentUtterance || (!agent && hostUtterances > 0)) yield* Deferred.succeed(done, undefined)
          return
        }
        const { _tag, ...rest } = e as { _tag: string } & Record<string, unknown>
        log(`event ${_tag} ${JSON.stringify(rest).slice(0, 240)}`)
      })
    ),
    Effect.forkDetach
  )
  yield* Effect.sleep("300 millis")

  if (watchSeconds !== undefined) {
    log(`watching events for ${watchSeconds}s`)
    yield* Effect.sleep(`${watchSeconds} seconds`)
    yield* Fiber.interrupt(events)
    return
  }

  if (text) {
    const res = yield* client.SendSpokenText({ text, focusAgentId: agent ? AgentId.make(agent) : null })
    log(`SendSpokenText -> ${res.receipt ? res.receipt.summary : "no action"}`)
  } else {
    const sessionId = SessionId.make(crypto.randomUUID())
    const pcm = readFileSync(pcmPath!)
    const results = yield* client.OpenMic({ sessionId, focusAgentId: AgentId.make(agent!), handsFree: false }).pipe(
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
  }

  const finished = yield* Deferred.await(done).pipe(Effect.timeoutOption(`${waitSeconds} seconds`))
  yield* Fiber.interrupt(events)
  if (finished._tag === "None") return yield* Effect.die(`no spoken reply within ${waitSeconds}s`)
  log("spoken reply received")
})

program.pipe(Effect.scoped, Effect.provide(ProtocolLive), Effect.runPromise).then(
  () => process.exit(0),
  (e) => {
    console.error(e)
    process.exit(1)
  }
)
