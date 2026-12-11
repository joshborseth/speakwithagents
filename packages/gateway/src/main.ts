import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { BunHttpServer, BunRuntime, BunServices } from "@effect/platform-bun"
import { Config, Effect, Layer } from "effect"
import { Command, Flag } from "effect/cli"
import { HttpRouter, UrlParams } from "effect/http"
import { PersonaRegistryLive } from "./agents/PersonaRegistry.ts"
import { DEFAULT_TOKEN_FILE, ensureGatewayToken, GatewayAuthMiddleware, pairingUrl } from "./auth/GatewayToken.ts"
import { AppClusterLive } from "./cluster/ClusterLayer.ts"
import { expandHome, GatewayConfig, type GatewaySettings } from "./config/GatewayConfig.ts"
import { EventLogServerLive } from "./eventlog/EventLogServerLayer.ts"
import { TracingLive } from "./observability/Tracing.ts"
import { GatewayHubLive } from "./rpc/GatewayHub.ts"
import { GatewayRpcRoute, HealthRoute, StatusRoute } from "./rpc/RpcServerLayer.ts"
import { FakeSttLive, HexSttLive } from "./speech/Stt.ts"
import { FakeTtsLive, KokoroTtsLive } from "./speech/Tts.ts"
import { HostRouterLive } from "./t3/HostRouter.ts"
import { SqlGatewayStoreLive } from "./store/GatewayStore.ts"
import { DryRunT3ClientLayer, FakeT3ClientLayer, LiveT3ClientLayer } from "./t3/T3Client.ts"

const environmentFlag = Flag.Literals("env", ["personal", "work"]).pipe(
  Flag.withDescription("Gateway environment identity (personal or work)"),
  Flag.withFallbackConfig(Config.Literals(["personal", "work"], "SWA_ENV")),
  Flag.withDefault("personal" as const)
)

const portFlag = Flag.Int("port").pipe(
  Flag.withDescription("HTTP/WebSocket port"),
  Flag.withFallbackConfig(Config.Port("PORT")),
  Flag.withDefault(8787)
)

const dbFlag = Flag.String("db").pipe(
  Flag.withDescription("SQLite path for cluster, workflows, and eventlog"),
  Flag.withFallbackConfig(Config.String("SWA_DB")),
  Flag.withDefault("./data/gateway.sqlite")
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

const buildSettings = (args: {
  readonly env: "personal" | "work"
  readonly port: number
  readonly db: string
  readonly trace: "off" | "console" | "otlp"
  readonly demo: boolean
}): GatewaySettings => ({
  environment: args.env,
  port: args.port,
  dbPath: expandHome(args.db),
  trace: args.trace,
  otlpEndpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://127.0.0.1:4318/v1/traces",
  t3Origin: process.env.T3_ORIGIN ?? "http://127.0.0.1:3773",
  t3McpTokenFile: expandHome(process.env.T3_MCP_TOKEN_FILE ?? "~/.config/speakwithagents/t3-mcp-token"),
  t3WsBearerFile: expandHome(process.env.T3_WS_BEARER_FILE ?? "~/.config/speakwithagents/t3-ws-bearer"),
  t3HostProjectId: process.env.T3_HOST_PROJECT_ID,
  t3HostThreadId: process.env.T3_HOST_THREAD_ID,
  hostWorkspace: expandHome(process.env.SWA_HOST_WORKSPACE ?? "~/.local/share/speakwithagents/host-workspace"),
  hostModel: {
    instanceId: process.env.SWA_HOST_PROVIDER ?? "claudeAgent",
    model: process.env.SWA_HOST_MODEL ?? "claude-haiku-5-5"
  },
  hostTimeoutMs: Number(process.env.SWA_HOST_TIMEOUT_MS ?? 30_000),
  tokenFile: expandHome(process.env.SWA_TOKEN_FILE ?? DEFAULT_TOKEN_FILE),
  dryRunActions: process.env.SWA_DRY_RUN_ACTIONS === "1",
  hexBin: expandHome(process.env.HEX_BIN ?? "~/.cache/speakwithagents/bin/hex"),
  hexModel: process.env.HEX_MODEL ?? "parakeet_unified_en",
  hexLanguage: process.env.HEX_LANGUAGE ?? "en",
  kokoroPython: expandHome(process.env.KOKORO_PYTHON ?? "~/.cache/kokoro-trial/.venv/bin/python"),
  kokoroModelDir: expandHome(process.env.KOKORO_MODEL_DIR ?? "~/.cache/kokoro-trial/models"),
  hearTimeoutSeconds: Number(process.env.SWA_HEAR_TIMEOUT_S ?? 900),
  demoMode: args.demo
})

const serve = Command.make(
  "serve",
  { env: environmentFlag, port: portFlag, db: dbFlag, trace: traceFlag, demo: demoFlag },
  (args) => {
    const settings = buildSettings(args)
    const workerScript = resolve(import.meta.dirname, "../scripts/kokoro_worker.py")

    const token = ensureGatewayToken(settings.tokenFile)

    const baseT3Layer = settings.demoMode
      ? FakeT3ClientLayer(settings.environment)
      : LiveT3ClientLayer({
          origin: settings.t3Origin,
          mcpTokenFile: settings.t3McpTokenFile,
          wsBearerFile: settings.t3WsBearerFile
        })
    const t3Layer = settings.dryRunActions
      ? DryRunT3ClientLayer.pipe(Layer.provide(baseT3Layer))
      : baseT3Layer

    const sttLayer =
      settings.demoMode || !existsSync(settings.hexBin)
        ? FakeSttLive()
        : HexSttLive({
            hexBin: settings.hexBin,
            model: settings.hexModel,
            language: settings.hexLanguage
          })

    const ttsLayer =
      settings.demoMode || !existsSync(settings.kokoroPython)
        ? FakeTtsLive
        : KokoroTtsLive({
            pythonBin: settings.kokoroPython,
            workerScript,
            modelDir: settings.kokoroModelDir
          })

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
      Layer.provideMerge(SqlGatewayStoreLive),
      Layer.provideMerge(sttLayer),
      Layer.provideMerge(ttsLayer),
      Layer.provideMerge(GatewayConfig.layer(settings))
    )

    return HttpRouter.serve(
      Layer.mergeAll(GatewayRpcRoute, HealthRoute, StatusRoute, GatewayAuthMiddleware(token)).pipe(
        Layer.provideMerge(EventLogServerLive)
      )
    ).pipe(
      Layer.provide(appServices),
      Layer.provide(AppClusterLive(settings.dbPath, settings.hearTimeoutSeconds)),
      Layer.provide(BunHttpServer.layer({ port: settings.port, hostname: process.env.SWA_HOST ?? "127.0.0.1" })),
      Layer.provide(TracingLive(settings.trace, settings.otlpEndpoint)),
      // Keep the access token out of traces (`/rpc?token=...`).
      Layer.provide(Layer.succeed(UrlParams.CurrentRedactedNames, [...UrlParams.CurrentRedactedNames.defaultValue(), "token"])),
      Layer.tap(() =>
        Effect.logInfo(
          `[gateway] listening on port ${settings.port}${settings.dryRunActions ? " (dry run: only smoke threads and the Host are acted on)" : ""}`
        )
      ),
      Layer.launch
    )
  }
).pipe(Command.withDescription("Run the SpeakWithAgents Effect voice gateway"))

const doctor = Command.make("doctor", {}, () =>
  Effect.sync(() => {
    const settings = buildSettings({
      env: "personal",
      port: 8787,
      db: "./data/gateway.sqlite",
      trace: "off",
      demo: false
    })
    const checks = [
      ["Hex binary", settings.hexBin, existsSync(settings.hexBin)],
      ["Kokoro Python", settings.kokoroPython, existsSync(settings.kokoroPython)],
      ["Kokoro ONNX model", `${settings.kokoroModelDir}/kokoro-v1.0.onnx`, existsSync(`${settings.kokoroModelDir}/kokoro-v1.0.onnx`)],
      ["T3 MCP token", settings.t3McpTokenFile, existsSync(settings.t3McpTokenFile)]
    ] as const
    for (const [label, path, ok] of checks) {
      console.log(`${ok ? "✓" : "✗"} ${label}: ${path}`)
    }
  })
).pipe(Command.withDescription("Verify Hex, Kokoro, and T3 prerequisites on this host"))

const setupHex = Command.make("setup-hex", {}, () =>
  Effect.tryPromise(async () => {
    const target = expandHome(process.env.HEX_BIN ?? "~/.cache/speakwithagents/bin/hex")
    mkdirSync(dirname(target), { recursive: true })
    const arch = process.arch === "arm64" ? "arm64" : "x64"
    const url = `https://github.com/anomalyco/hex/releases/download/v3.7.0/hex-3.7.0-linux-${arch}`
    console.log(`Downloading embedded Hex v3.7.0 (${arch}) -> ${target}`)
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`)
    writeFileSync(target, Buffer.from(await res.arrayBuffer()))
    chmodSync(target, 0o755)
    console.log(`Installed embedded Hex binary at ${target}`)
  })
).pipe(Command.withDescription("Download the standalone Linux Hex binary for embedded STT"))

const publicUrlFlag = Flag.String("public-url").pipe(
  Flag.withDescription("The gateway's public WebSocket URL as the app reaches it, e.g. wss://<host>:<port>/rpc")
)

const pair = Command.make("pair", { publicUrl: publicUrlFlag }, ({ publicUrl }) =>
  Effect.try({
    try: () => {
      const token = ensureGatewayToken(expandHome(process.env.SWA_TOKEN_FILE ?? DEFAULT_TOKEN_FILE))
      console.log(pairingUrl(publicUrl, token))
    },
    catch: (e) => (e instanceof Error ? e : new Error(String(e)))
  })
).pipe(Command.withDescription("Print the URL (with access token) to paste into the app"))

const cli = Command.make("swa-gateway").pipe(
  Command.withDescription("SpeakWithAgents Effect v4 voice gateway"),
  Command.withSubcommands([serve, pair, doctor, setupHex])
)

cli.pipe(Command.run({ version: "0.1.0" }), Effect.provide(BunServices.layer), BunRuntime.runMain)
