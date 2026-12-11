import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { Effect } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

export const DEFAULT_TOKEN_FILE = "~/.config/speakwithagents/gateway-token"

/** Reads the gateway access token, creating it (32 random bytes, base64url, mode 0600) if missing. */
export const ensureGatewayToken = (path: string): string => {
  if (existsSync(path)) {
    const existing = readFileSync(path, "utf8").trim()
    if (existing.length >= 32) return existing
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const token = randomBytes(32).toString("base64url")
  writeFileSync(path, `${token}\n`, { mode: 0o600 })
  chmodSync(path, 0o600)
  return token
}

/** Constant-time comparison (hashing first so differing lengths take the same path). */
export const tokenMatches = (provided: string | null | undefined, expected: string): boolean => {
  if (!provided) return false
  const a = createHash("sha256").update(provided).digest()
  const b = createHash("sha256").update(expected).digest()
  return timingSafeEqual(a, b)
}

/** Paths reachable without the token. */
const OPEN_PATHS = new Set(["/health"])

/** Pulls the token from `?token=` (the app's WebSocket can only set the URL) or `Authorization: Bearer`. */
export const tokenFromRequest = (url: string, authorization: string | undefined): string | null => {
  const query = new URL(url, "http://gateway.invalid").searchParams.get("token")
  if (query) return query
  const match = authorization?.match(/^Bearer\s+(.+)$/i)
  return match?.[1]?.trim() ?? null
}

/**
 * Global middleware: every route except `/health` needs the token. It answers 401 before the
 * wrapped handler runs, so a WebSocket route (`/rpc`, `/eventlog`) is never upgraded without it.
 */
export const GatewayAuthMiddleware = (token: string) =>
  HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function*() {
        const request = yield* HttpServerRequest.HttpServerRequest
        const pathname = new URL(request.url, "http://gateway.invalid").pathname
        if (OPEN_PATHS.has(pathname)) return yield* httpEffect
        if (!tokenMatches(tokenFromRequest(request.url, request.headers["authorization"]), token)) {
          return HttpServerResponse.text("unauthorized", { status: 401 })
        }
        return yield* httpEffect
      }),
    { global: true }
  )

/** Builds the URL the app pastes: `<public-url>?token=<token>`. */
export const pairingUrl = (publicUrl: string, token: string): string => {
  const url = new URL(publicUrl)
  if (url.protocol !== "wss:" && url.protocol !== "ws:") {
    throw new Error(`--public-url must start with wss:// (got ${url.protocol}//)`)
  }
  if (!url.pathname.endsWith("/rpc")) {
    throw new Error("--public-url must end with /rpc")
  }
  url.searchParams.set("token", token)
  return url.href
}
