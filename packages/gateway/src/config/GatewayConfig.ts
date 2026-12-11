import { homedir } from "node:os"
import { resolve } from "node:path"
import type { Environment } from "@swa/protocol"
import { Context, Layer } from "effect"

export const expandHome = (raw: string): string =>
  raw.startsWith("~/") ? resolve(homedir(), raw.slice(2)) : resolve(raw)

export interface GatewaySettings {
  readonly environment: Environment
  readonly port: number
  readonly dbPath: string
  readonly trace: "off" | "console" | "otlp"
  readonly otlpEndpoint: string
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
  readonly hexModel: string
  readonly hexLanguage: string
  readonly kokoroPython: string
  readonly kokoroModelDir: string
  readonly hearTimeoutSeconds: number
  readonly demoMode: boolean
}

export class GatewayConfig extends Context.Service<GatewayConfig, GatewaySettings>()(
  "swa/GatewayConfig"
) {
  static readonly layer = (settings: GatewaySettings) => Layer.succeed(GatewayConfig, settings)
}
