/**
 * Gateway-side checks for the app end-to-end test (apps/native/scripts/lib/gateway-e2e.sh): the
 * real app is pointed at a demo gateway, and this script asks that gateway what the app did.
 *
 *   bun scripts/app-e2e.ts agents --url ws://127.0.0.1:<port>/rpc --token-file <file>
 *     Prints the gateway's agents, one per line: "<persona name>\t<thread title>".
 *
 *   bun scripts/app-e2e.ts check <connected|voice> --url ... --token-file <file>
 *       [--client-prefix swa-native-] [--timeout <seconds>] [--min-mic-bytes <n>]
 *     Polls /status (its `activity` counters) until every check of the stage passes or the
 *     timeout runs out, then prints one line per check: "PASS<TAB>check<TAB>detail" or
 *     "FAIL<TAB>check<TAB>detail". Exits 1 if any check failed.
 *
 *     connected: an app client (clientId starting with --client-prefix) holds a SubscribeEvents
 *                stream and got its agents snapshot; it read the speech history.
 *     voice:     the always-listening app opened a mic session on its own (no talk button),
 *                carried at least --min-mic-bytes of PCM, closed it, and the gateway answered
 *                it: the demo gateway's speech-to-text hears "Nova, how is everyone doing?",
 *                which is addressed to the orchestrator even as ambient speech. The app client
 *                was then sent a spoken reply with audio.
 *
 * The token is read from the file (or SWA_GATEWAY_TOKEN) and never printed.
 */
import { readFileSync } from "node:fs"
import { GatewayRpcs } from "@swa/protocol"
import { Effect, Layer } from "effect"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"
import type { ActivitySnapshot, ClientActivity } from "../src/rpc/GatewayActivity.ts"

const argv = process.argv.slice(2)
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : undefined
}

const usage = () => {
  console.error("usage: app-e2e.ts <agents|check <connected|voice>> --url ws://127.0.0.1:<port>/rpc --token-file <file>")
  process.exit(2)
}

const url = arg("url")
const tokenFile = arg("token-file")
if (!url || (!tokenFile && !process.env.SWA_GATEWAY_TOKEN)) usage()
const token = process.env.SWA_GATEWAY_TOKEN ?? readFileSync(tokenFile!, "utf8").trim()
const httpBase = new URL(url!.replace(/^ws/, "http"))

interface Status {
  readonly ok: boolean
  readonly demoMode: boolean
  readonly activity?: ActivitySnapshot
}

const readStatus = async (): Promise<Status> => {
  const res = await fetch(new URL("/status", httpBase), { headers: { authorization: `Bearer ${token}` } })
  if (res.status !== 200) throw new Error(`/status answered ${res.status}`)
  return (await res.json()) as Status
}

interface Check {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

const appClients = (activity: ActivitySnapshot, prefix: string): Array<[string, ClientActivity]> =>
  Object.entries(activity.clients).filter(([id]) => id.startsWith(prefix))

const sum = (clients: Array<[string, ClientActivity]>, key: keyof ClientActivity) =>
  clients.reduce((n, [, c]) => n + c[key], 0)

const stages: Record<string, (activity: ActivitySnapshot, prefix: string, minMicBytes: number) => ReadonlyArray<Check>> = {
  connected: (a, prefix) => {
    const clients = appClients(a, prefix)
    const subscribed = clients.filter(([, c]) => c.subscriptions > 0)
    return [
      {
        name: "app connected with its token",
        ok: subscribed.length > 0,
        detail: subscribed.length > 0
          ? `${subscribed.map(([id]) => id).join(", ")} holds SubscribeEvents (the token is required on /rpc)`
          : `no ${prefix}* client subscribed; clients: ${Object.keys(a.clients).join(", ") || "none"}`
      },
      {
        name: "app got the agents snapshot",
        ok: sum(subscribed, "snapshots") > 0,
        detail: `${sum(subscribed, "snapshots")} AgentsSnapshot event(s) delivered`
      },
      {
        name: "app read the speech history",
        ok: (a.rpcs["ListSpeechHistory"] ?? 0) > 0,
        detail: `ListSpeechHistory called ${a.rpcs["ListSpeechHistory"] ?? 0} time(s)`
      }
    ]
  },
  voice: (a, prefix, minMicBytes) => {
    const clients = appClients(a, prefix)
    const mic = a.mic
    return [
      {
        name: "mic session opened by the app",
        ok: mic.opened > 0 && sum(clients, "micSessions") > 0,
        detail: `OpenMic ${mic.opened}, from the app ${sum(clients, "micSessions")}`
      },
      {
        name: "mic audio streamed",
        ok: mic.bytes >= minMicBytes,
        detail: `${mic.bytes} bytes in ${mic.chunks} PushAudio call(s) (at least ${minMicBytes} expected)`
      },
      {
        name: "mic session closed and answered",
        ok: mic.closed > 0 && mic.transcribed > 0,
        detail: `CloseMic ${mic.closed}, answered ${mic.transcribed}, left alone ${mic.ignored ?? 0}, empty ${mic.empty}`
      },
      {
        name: "spoken reply sent to the app",
        ok: sum(clients, "utterances") > 0 && sum(clients, "audioBytes") > 0,
        detail: `${sum(clients, "utterances")} utterance(s), ${sum(clients, "audioBytes")} bytes of TTS audio delivered`
      }
    ]
  }
}

const check = async (stage: string) => {
  const run = stages[stage]
  if (!run) usage()
  const prefix = arg("client-prefix") ?? "swa-native-"
  const timeoutMs = Number(arg("timeout") ?? 30) * 1000
  const minMicBytes = Number(arg("min-mic-bytes") ?? 1)
  const deadline = Date.now() + timeoutMs
  let checks: ReadonlyArray<Check> = [{ name: "gateway /status", ok: false, detail: "not read yet" }]
  while (true) {
    try {
      const status = await readStatus()
      checks = status.activity
        ? run!(status.activity, prefix, minMicBytes)
        : [{ name: "gateway /status", ok: false, detail: "no activity counters (an older gateway?)" }]
    } catch (error) {
      checks = [{ name: "gateway /status", ok: false, detail: String(error) }]
    }
    if (checks.every((c) => c.ok) || Date.now() >= deadline) break
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}\t${c.name}\t${c.detail}`)
  return checks.every((c) => c.ok) ? 0 : 1
}

const agents = () => {
  const rpcUrl = new URL(url!)
  rpcUrl.searchParams.set("token", token)
  const protocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(Socket.layerWebSocket(rpcUrl.href)),
    Layer.provide(Socket.layerWebSocketConstructorGlobal),
    Layer.provide(RpcSerialization.layerNdjson)
  )
  return Effect.gen(function*() {
    const client = yield* RpcClient.make(GatewayRpcs)
    const list = yield* client.ListAgents()
    for (const agent of list) console.log(`${agent.persona.name}\t${agent.title}`)
    return 0
  }).pipe(Effect.scoped, Effect.provide(protocol), Effect.timeout("15 seconds"), Effect.runPromise)
}

const command = argv[0]
const main = command === "agents" ? agents() : command === "check" ? check(argv[1] ?? "") : (usage() as never)
main.then(
  (code) => process.exit(code),
  (error) => {
    console.error(error)
    process.exit(1)
  }
)
