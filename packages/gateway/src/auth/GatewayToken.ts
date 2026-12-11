import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { Effect, FileSystem, Path, Redacted, Schema } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

export class GatewayTokenError extends Schema.TaggedError<GatewayTokenError>()("GatewayTokenError", {
  path: Schema.String,
  reason: Schema.String
}) {}

const MIN_TOKEN_LENGTH = 32

/**
 * Reads the gateway access token, creating it (32 random bytes, base64url, mode 0600, in a 0700
 * directory) if the file is missing or holds something too short to be a token.
 */
export const ensureGatewayToken = Effect.fn("GatewayToken.ensure")(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const fail = (reason: string) => new GatewayTokenError({ path: file, reason })

  const existing = yield* fs.readFileString(file).pipe(
    Effect.map((text) => text.trim()),
    Effect.catchTag("PlatformError", (e) =>
      e.reason._tag === "NotFound" ? Effect.succeed("") : Effect.fail(fail(e.message))
    )
  )
  if (existing.length >= MIN_TOKEN_LENGTH) return Redacted.make(existing)

  const token = randomBytes(32).toString("base64url")
  yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 }).pipe(
    Effect.andThen(fs.writeFileString(file, `${token}\n`, { mode: 0o600 })),
    // `mode` only applies when the file is created; tighten a pre-existing short file too.
    Effect.andThen(fs.chmod(file, 0o600)),
    Effect.mapError((e) => fail(e.message))
  )
  yield* Effect.logInfo(`[auth] created a new gateway access token in ${file}`)
  return Redacted.make(token)
})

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
 * Global middleware: every route except `/health` needs the token, including both WebSocket
 * routes (`/rpc` and `/eventlog`). A global middleware wraps the router's whole handler, so it
 * covers routes registered by any layer (the event-log RPC server registers its own), and it
 * answers 401 before the wrapped handler runs, so a WebSocket is never upgraded without it.
 */
export const GatewayAuthMiddleware = (token: Redacted.Redacted<string>) =>
  HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function*() {
        const request = yield* HttpServerRequest.HttpServerRequest
        const pathname = new URL(request.url, "http://gateway.invalid").pathname
        if (OPEN_PATHS.has(pathname)) return yield* httpEffect
        if (!tokenMatches(tokenFromRequest(request.url, request.headers["authorization"]), Redacted.value(token))) {
          return HttpServerResponse.text("unauthorized", { status: 401 })
        }
        return yield* httpEffect
      }),
    { global: true }
  )

export class PairingUrlError extends Schema.TaggedError<PairingUrlError>()("PairingUrlError", {
  reason: Schema.String
}) {}

/** Builds the URL the app pastes: `<public-url>?token=<token>`. */
export const pairingUrl = (publicUrl: string, token: Redacted.Redacted<string>): Effect.Effect<string, PairingUrlError> =>
  Effect.gen(function*() {
    const url = yield* Effect.try({
      try: () => new URL(publicUrl),
      catch: () => new PairingUrlError({ reason: `--public-url is not a URL: ${publicUrl}` })
    })
    if (url.protocol !== "wss:" && url.protocol !== "ws:") {
      return yield* new PairingUrlError({ reason: `--public-url must start with wss:// (got ${url.protocol}//)` })
    }
    if (!url.pathname.endsWith("/rpc")) {
      return yield* new PairingUrlError({ reason: "--public-url must end with /rpc" })
    }
    url.searchParams.set("token", Redacted.value(token))
    return url.href
  })
