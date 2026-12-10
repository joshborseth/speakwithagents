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
