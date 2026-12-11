import { BunHttpServer, BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, Console, Effect, FileSystem, Layer, Path } from "effect"
import { Command, Flag } from "effect/cli"
import { FetchHttpClient, HttpClient, HttpRouter, UrlParams } from "effect/http"
import { PersonaRegistryLive } from "./agents/PersonaRegistry.ts"
import { ensureGatewayToken, GatewayAuthMiddleware, pairingUrl } from "./auth/GatewayToken.ts"
import { DeliveriesLive } from "./cluster/ClusterLayer.ts"
import {
  DEFAULT_DB,
  DEFAULT_PORT,
  GatewayConfig,
  type GatewaySettings,
  loadGatewaySettings
} from "./config/GatewayConfig.ts"
import { EventLogRouteLive, EventLogStoreLive } from "./eventlog/EventLogServerLayer.ts"
import { SpeechHistoryLive } from "./eventlog/SpeechHistory.ts"
import { SpeechJournalLive } from "./eventlog/SpeechJournal.ts"
import { TracingLive } from "./observability/Tracing.ts"
import { GatewayHubLive } from "./rpc/GatewayHub.ts"
import { GatewayRpcRoute, HealthRoute, StatusRoute } from "./rpc/RpcServerLayer.ts"
import { FakeSttLive, HexSttLive } from "./speech/Stt.ts"
import { FakeTtsLive, KokoroTtsLive } from "./speech/Tts.ts"
import { SqliteLive } from "./store/SqliteLive.ts"
import { SqlGatewayStoreLive } from "./store/GatewayStore.ts"
import { HostRouterLive } from "./t3/HostRouter.ts"
import { DryRunT3ClientLayerWith, FakeT3ClientLayer, LiveT3ClientLayer } from "./t3/T3Client.ts"

const VERSION = "0.1.0"
const HEX_VERSION = "3.7.0"

const environmentFlag = Flag.Literals("env", ["personal", "work"]).pipe(
  Flag.withDescription("Gateway environment identity (personal or work)"),
  Flag.withFallbackConfig(Config.Literals(["personal", "work"], "SWA_ENV")),
  Flag.withDefault("personal" as const)
)

const portFlag = Flag.Int("port").pipe(
  Flag.withDescription("HTTP/WebSocket port"),
  Flag.withFallbackConfig(Config.Port("PORT")),
  Flag.withDefault(DEFAULT_PORT)
)

const dbFlag = Flag.String("db").pipe(
  Flag.withDescription("SQLite path for cluster, workflows, and eventlog"),
  Flag.withFallbackConfig(Config.String("SWA_DB")),
  Flag.withDefault(DEFAULT_DB)
)

const traceFlag = Flag.Literals("trace", ["off", "console", "otlp"]).pipe(
  Flag.withDescription("OpenTelemetry tracing output"),
  Flag.withFallbackConfig(Config.Literals(["off", "console", "otlp"], "SWA_TRACE")),
  Flag.withDefault("off" as const)
)

const demoFlag = Flag.Boolean("demo").pipe(
  Flag.withDescription("Run with in-memory demo T3 agents and fake speech engines (no tokens/models required)"),
  Flag.withDefault(false)
)

/** The whole gateway as one layer, for a given configuration. */
const gatewayLayer = Effect.fn("gatewayLayer")(function*(settings: GatewaySettings) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const token = yield* ensureGatewayToken(settings.tokenFile)

  const baseT3Layer = settings.demoMode
    ? FakeT3ClientLayer(settings.environment)
    : LiveT3ClientLayer({
      origin: settings.t3Origin,
      mcpTokenFile: settings.t3McpTokenFile,
      wsBearerFile: settings.t3WsBearerFile
    })
  const t3Layer = settings.dryRunActions
    // Smoke threads run on the Host's small model, not whatever the owner uses in the project.
    ? DryRunT3ClientLayerWith({ smokeModel: settings.hostModel }).pipe(Layer.provide(baseT3Layer))
    : baseT3Layer

  const useHex = !settings.demoMode && (yield* fs.exists(settings.hexBin))
  const useKokoro = !settings.demoMode && (yield* fs.exists(settings.kokoroPython))
  if (!settings.demoMode && !useHex) yield* Effect.logWarning(`[stt] no Hex binary at ${settings.hexBin}; using fake STT`)
  if (!settings.demoMode && !useKokoro) {
    yield* Effect.logWarning(`[tts] no Kokoro Python at ${settings.kokoroPython}; using fake TTS`)
  }
  const sttLayer = useHex
    ? HexSttLive({ hexBin: settings.hexBin, model: settings.hexModel, language: settings.hexLanguage })
    : FakeSttLive()
  const ttsLayer = useKokoro
    ? KokoroTtsLive({
      pythonBin: settings.kokoroPython,
      workerScript: path.resolve(import.meta.dirname, "../scripts/kokoro_worker.py"),
      modelDir: settings.kokoroModelDir
    })
    : FakeTtsLive

  // One SQLite file: cluster + workflow state, the AgentThread table, the event log, the store.
  const storage = Layer.mergeAll(EventLogStoreLive, DeliveriesLive(settings.hearTimeoutSeconds), SqlGatewayStoreLive)
    .pipe(Layer.provideMerge(SqliteLive(settings.dbPath)))

  const appServices = GatewayHubLive.pipe(
    Layer.provideMerge(
      HostRouterLive({
        environment: settings.environment,
        hostProjectId: settings.t3HostProjectId,
        hostThreadId: settings.t3HostThreadId,
        demoMode: settings.demoMode,
        hostWorkspace: settings.hostWorkspace,
        hostModel: settings.hostModel,
        hostTimeoutMs: settings.hostTimeoutMs
      })
    ),
    Layer.provideMerge(PersonaRegistryLive),
    Layer.provideMerge(t3Layer),
    Layer.provideMerge(sttLayer),
    Layer.provideMerge(ttsLayer),
    Layer.provideMerge(SpeechJournalLive),
    Layer.provideMerge(SpeechHistoryLive),
    Layer.provideMerge(storage),
    Layer.provideMerge(GatewayConfig.layer(settings))
  )

  const routes = Layer.mergeAll(
    GatewayRpcRoute(settings.serialization),
    EventLogRouteLive,
    HealthRoute,
    StatusRoute,
    GatewayAuthMiddleware(token)
  )

  return HttpRouter.serve(routes).pipe(
    Layer.provide(appServices),
    Layer.provide(BunHttpServer.layer({ port: settings.port, hostname: settings.bindHost })),
    Layer.provide(TracingLive(settings.trace, settings.otlpEndpoint)),
    // Keep the access token out of traces and request logs (`/rpc?token=...`).
    Layer.provide(
      Layer.succeed(UrlParams.CurrentRedactedNames, [...UrlParams.CurrentRedactedNames.defaultValue(), "token"])
    ),
    Layer.tap(() =>
      Effect.logInfo(
        `[gateway] ${settings.environment} listening on ${settings.bindHost}:${settings.port}${
          settings.demoMode ? " (demo)" : ""
        }${settings.dryRunActions ? " (dry run: only smoke threads and the Host are acted on)" : ""}`
      )
    )
  )
})

const serve = Command.make(
  "serve",
  { env: environmentFlag, port: portFlag, db: dbFlag, trace: traceFlag, demo: demoFlag },
  (flags) =>
    loadGatewaySettings(flags).pipe(
      Effect.flatMap(gatewayLayer),
      Effect.flatMap(Layer.launch)
    )
).pipe(Command.withDescription("Run the SpeakWithAgents Effect voice gateway"))

const doctor = Command.make("doctor", {}, () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const settings = yield* loadGatewaySettings()
    const checks = [
      ["Hex binary", settings.hexBin],
      ["Kokoro Python", settings.kokoroPython],
      ["Kokoro ONNX model", path.join(settings.kokoroModelDir, "kokoro-v1.0.onnx")],
      ["Kokoro voices", path.join(settings.kokoroModelDir, "voices-v1.0.bin")],
      ["T3 MCP token", settings.t3McpTokenFile],
      ["Gateway access token", settings.tokenFile]
    ] as const
    for (const [label, file] of checks) {
      const ok = yield* fs.exists(file)
      yield* Console.log(`${ok ? "✓" : "✗"} ${label}: ${file}`)
    }
    yield* Console.log(`  environment=${settings.environment} port=${settings.port} db=${settings.dbPath}`)
  })
).pipe(Command.withDescription("Verify Hex, Kokoro, and T3 prerequisites on this host"))

const setupHex = Command.make("setup-hex", {}, () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)
    const { hexBin } = yield* loadGatewaySettings()
    const arch = process.arch === "arm64" ? "arm64" : "x64"
    const url = `https://github.com/anomalyco/hex/releases/download/v${HEX_VERSION}/hex-${HEX_VERSION}-linux-${arch}`
    yield* Console.log(`Downloading embedded Hex v${HEX_VERSION} (${arch}) -> ${hexBin}`)
    const body = yield* client.get(url).pipe(Effect.flatMap((res) => res.arrayBuffer))
    yield* fs.makeDirectory(path.dirname(hexBin), { recursive: true })
    yield* fs.writeFile(hexBin, new Uint8Array(body), { mode: 0o755 })
    yield* fs.chmod(hexBin, 0o755)
    yield* Console.log(`Installed embedded Hex binary at ${hexBin}`)
  }).pipe(Effect.provide(FetchHttpClient.layer))
).pipe(Command.withDescription("Download the standalone Linux Hex binary for embedded STT"))

const publicUrlFlag = Flag.String("public-url").pipe(
  Flag.withDescription("The gateway's public WebSocket URL as the app reaches it, e.g. wss://<host>:<port>/rpc")
)

const pair = Command.make("pair", { publicUrl: publicUrlFlag }, ({ publicUrl }) =>
  Effect.gen(function*() {
    const settings = yield* loadGatewaySettings()
    const token = yield* ensureGatewayToken(settings.tokenFile)
    yield* Console.log(yield* pairingUrl(publicUrl, token))
  })
).pipe(Command.withDescription("Print the URL (with access token) to paste into the app"))

const cli = Command.make("swa-gateway").pipe(
  Command.withDescription("SpeakWithAgents Effect v4 voice gateway"),
  Command.withSubcommands([serve, pair, doctor, setupHex])
)

cli.pipe(Command.run({ version: VERSION }), Effect.provide(BunServices.layer), BunRuntime.runMain)
