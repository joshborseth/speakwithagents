import { homedir } from "node:os"
import { MODEL_IDS, type ModelId } from "@kitlangton/hex"
import { type Environment, HOST_PERSONA } from "@swa/protocol"
import { Config, Context, Effect, Layer, Option, Path, Schema } from "effect"

export type TraceMode = "off" | "console" | "otlp"
export type RpcSerializationMode = "ndjson" | "binary"

export interface GatewaySettings {
  readonly environment: Environment
  readonly port: number
  /** Interface the HTTP server binds (SWA_HOST, default 127.0.0.1). */
  readonly bindHost: string
  readonly dbPath: string
  readonly trace: TraceMode
  readonly otlpEndpoint: string
  /** Wire format of `/rpc` (SWA_SERIALIZATION; `/eventlog` is always SchemaBinary). */
  readonly serialization: RpcSerializationMode
  readonly t3Origin: string
  readonly t3McpTokenFile: string
  readonly t3WsBearerFile: string
  readonly t3HostProjectId: string | undefined
  readonly t3HostThreadId: string | undefined
  /** Empty directory the Host's own T3 project points at. */
  readonly hostWorkspace: string
  readonly hostModel: { readonly instanceId: string; readonly model: string }
  readonly hostTimeoutMs: number
  /** File holding the gateway access token (created on first `serve`). */
  readonly tokenFile: string
  /** SWA_DRY_RUN_ACTIONS=1: only act on "SWA smoke" threads and the Host; log everything else. */
  readonly dryRunActions: boolean
  readonly hexBin: string
  readonly hexModel: ModelId
  readonly hexLanguage: string
  readonly kokoroPython: string
  readonly kokoroModelDir: string
  /**
   * How long an unheard agent update is kept (SWA_HEAR_TIMEOUT_S). Updates are held while the
   * user is muted or in focus, so this covers a long mute.
   */
  readonly hearTimeoutSeconds: number
  /** What the user calls the orchestrator (SWA_ORCHESTRATOR_NAME); its spoken name in the app. */
  readonly orchestratorName: string
  /**
   * Lower-case words that address the orchestrator: its name and the spellings speech-to-text
   * produces for it (SWA_ORCHESTRATOR_ALIASES). Always includes the name itself.
   */
  readonly orchestratorAliases: ReadonlyArray<string>
  /** How long the floor must be quiet (no capture, no speech) before an agent speaks up unasked. */
  readonly announceGapMs: number
  readonly demoMode: boolean
}

export class GatewayConfig extends Context.Service<GatewayConfig, GatewaySettings>()(
  "swa/GatewayConfig"
) {
  static readonly layer = (settings: GatewaySettings) => Layer.succeed(GatewayConfig, settings)
}

export const DEFAULT_TOKEN_FILE = "~/.config/speakwithagents/gateway-token"
export const DEFAULT_HEX_BIN = "~/.cache/speakwithagents/bin/hex"
export const DEFAULT_DB = "./data/gateway.sqlite"
export const DEFAULT_PORT = 8787
export const DEFAULT_HEAR_TIMEOUT_S = 8 * 60 * 60
export const DEFAULT_ANNOUNCE_GAP_MS = 1_500

/**
 * The words that address the orchestrator when none are configured. For the default name these
 * are the spellings speech-to-text produces for "Nova"; no real names that merely sound close
 * ("Noah"), which would wake the orchestrator for someone else. Another name gets itself and its
 * possessive.
 */
export const defaultOrchestratorAliases = (name: string): ReadonlyArray<string> => {
  const lower = name.trim().toLowerCase()
  return lower === "nova" ? ["nova", "novah", "nova's"] : [lower, `${lower}'s`]
}

/** Lower-cased, trimmed, de-duplicated aliases, always including the name. */
export const orchestratorAliases = (name: string, configured: string | undefined): ReadonlyArray<string> => {
  const list = configured === undefined
    ? defaultOrchestratorAliases(name)
    : configured.split(",").map((a) => a.trim().toLowerCase()).filter((a) => a.length > 0)
  return [...new Set([name.trim().toLowerCase(), ...list])]
}

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))

const string = (name: string, fallback: string) => Config.String(name).pipe(Config.withDefault(fallback))
const optionalString = (name: string) =>
  Config.String(name).pipe(Config.option, Config.map(Option.getOrUndefined))

/**
 * Every environment variable the gateway reads, in one place, with defaults and validation.
 * Paths are raw here (they may start with `~/`); `loadGatewaySettings` resolves them.
 */
export const GatewayEnvConfig = Config.all({
  environment: Config.Literals(["personal", "work"], "SWA_ENV").pipe(Config.withDefault("personal" as const)),
  port: Config.Port("PORT").pipe(Config.withDefault(DEFAULT_PORT)),
  bindHost: string("SWA_HOST", "127.0.0.1"),
  db: string("SWA_DB", DEFAULT_DB),
  trace: Config.Literals(["off", "console", "otlp"], "SWA_TRACE").pipe(Config.withDefault("off" as const)),
  otlpEndpoint: string("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:4318/v1/traces"),
  serialization: Config.Literals(["ndjson", "binary"], "SWA_SERIALIZATION").pipe(
    Config.withDefault("ndjson" as const)
  ),
  t3Origin: string("T3_ORIGIN", "http://127.0.0.1:3773"),
  t3McpTokenFile: string("T3_MCP_TOKEN_FILE", "~/.config/speakwithagents/t3-mcp-token"),
  t3WsBearerFile: string("T3_WS_BEARER_FILE", "~/.config/speakwithagents/t3-ws-bearer"),
  t3HostProjectId: optionalString("T3_HOST_PROJECT_ID"),
  t3HostThreadId: optionalString("T3_HOST_THREAD_ID"),
  hostWorkspace: string("SWA_HOST_WORKSPACE", "~/.local/share/speakwithagents/host-workspace"),
  hostProvider: string("SWA_HOST_PROVIDER", "claudeAgent"),
  hostModel: string("SWA_HOST_MODEL", "claude-haiku-5-5"),
  hostTimeoutMs: Config.schema(PositiveInt, "SWA_HOST_TIMEOUT_MS").pipe(Config.withDefault(30_000)),
  tokenFile: string("SWA_TOKEN_FILE", DEFAULT_TOKEN_FILE),
  dryRunActions: Config.Boolean("SWA_DRY_RUN_ACTIONS").pipe(Config.withDefault(false)),
  hexBin: string("HEX_BIN", DEFAULT_HEX_BIN),
  hexModel: Config.Literals(MODEL_IDS, "HEX_MODEL").pipe(Config.withDefault("parakeet_unified_en" as const)),
  hexLanguage: string("HEX_LANGUAGE", "en"),
  kokoroPython: string("KOKORO_PYTHON", "~/.cache/kokoro-trial/.venv/bin/python"),
  kokoroModelDir: string("KOKORO_MODEL_DIR", "~/.cache/kokoro-trial/models"),
  hearTimeoutSeconds: Config.schema(PositiveInt, "SWA_HEAR_TIMEOUT_S").pipe(Config.withDefault(DEFAULT_HEAR_TIMEOUT_S)),
  orchestratorName: string("SWA_ORCHESTRATOR_NAME", HOST_PERSONA.name),
  orchestratorAliases: optionalString("SWA_ORCHESTRATOR_ALIASES"),
  home: string("HOME", homedir())
})

/** Values the `serve` command line can set; each one falls back to its environment variable. */
export interface CliOverrides {
  readonly env?: Environment | undefined
  readonly port?: number | undefined
  readonly db?: string | undefined
  readonly trace?: TraceMode | undefined
  readonly demo?: boolean | undefined
}

/** Reads and validates the whole gateway configuration. `serve`, `doctor` and `pair` all use this. */
export const loadGatewaySettings = Effect.fn("GatewayConfig.load")(function*(cli: CliOverrides = {}) {
  const path = yield* Path.Path
  const c = yield* GatewayEnvConfig
  const expand = (raw: string) => (raw.startsWith("~/") ? path.resolve(c.home, raw.slice(2)) : path.resolve(raw))
  const settings: GatewaySettings = {
    environment: cli.env ?? c.environment,
    port: cli.port ?? c.port,
    bindHost: c.bindHost,
    dbPath: expand(cli.db ?? c.db),
    trace: cli.trace ?? c.trace,
    otlpEndpoint: c.otlpEndpoint,
    serialization: c.serialization,
    t3Origin: c.t3Origin,
    t3McpTokenFile: expand(c.t3McpTokenFile),
    t3WsBearerFile: expand(c.t3WsBearerFile),
    t3HostProjectId: c.t3HostProjectId,
    t3HostThreadId: c.t3HostThreadId,
    hostWorkspace: expand(c.hostWorkspace),
    hostModel: { instanceId: c.hostProvider, model: c.hostModel },
    hostTimeoutMs: c.hostTimeoutMs,
    tokenFile: expand(c.tokenFile),
    dryRunActions: c.dryRunActions,
    hexBin: expand(c.hexBin),
    hexModel: c.hexModel,
    hexLanguage: c.hexLanguage,
    kokoroPython: expand(c.kokoroPython),
    kokoroModelDir: expand(c.kokoroModelDir),
    hearTimeoutSeconds: c.hearTimeoutSeconds,
    orchestratorName: c.orchestratorName.trim() || HOST_PERSONA.name,
    orchestratorAliases: orchestratorAliases(c.orchestratorName.trim() || HOST_PERSONA.name, c.orchestratorAliases),
    announceGapMs: DEFAULT_ANNOUNCE_GAP_MS,
    demoMode: cli.demo ?? false
  }
  return settings
})
