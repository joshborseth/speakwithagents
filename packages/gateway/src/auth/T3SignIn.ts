/**
 * Signs the gateway in to the local T3 Code server and keeps that sign-in from expiring.
 *
 * Two credentials, both written by this module:
 * - the MCP access token (`T3_MCP_TOKEN_FILE`): an OAuth 2.1 + PKCE sign-in as an "outside
 *   agent", the flow Claude Code and Codex use against `/mcp`. It is approved headlessly with a
 *   one-time pairing code from `t3 auth pairing create` instead of a browser.
 * - the WebSocket bearer (`T3_WS_BEARER_FILE`) from `t3 auth session issue`, for the approvals T3
 *   only accepts over its WebSocket RPC.
 *
 * Both are labelled "SpeakWithAgents gateway" so the owner can recognise them in T3's access
 * list. Each token file gets a sidecar `<file>.meta.json` with `issuedAt` and `expiresAt` (no
 * secrets) so `doctor` and the renewal fiber know when it runs out. Tokens are `Redacted` and
 * never logged; files are written 0600 (temp file, then rename) in a 0700 directory, and only
 * after every step succeeded, so a failed sign-in leaves the existing files untouched.
 */
import {
  Clock,
  Config,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Redacted,
  Schedule,
  Schema,
  Stream
} from "effect"
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

export const T3_SESSION_LABEL = "SpeakWithAgents gateway"
export const T3_ACCESS_LEVELS = ["read-only", "approval-required", "full-access"] as const
export type T3Access = typeof T3_ACCESS_LEVELS[number]

/** Renew when a credential has this little time left. */
export const RENEW_BEFORE = Duration.days(7)
/** How often the running gateway checks. */
export const RENEW_CHECK_INTERVAL = Duration.days(1)
/** The WebSocket bearer's lifetime (`t3 auth session issue --ttl`). */
const WS_BEARER_TTL = "30d"
const WS_BEARER_TTL_MS = Duration.toMillis(Duration.days(30))
/** The one-time pairing code only has to survive the next few requests. */
const PAIRING_TTL = "5m"
/** Never visited: the decision endpoint returns it with the code instead of redirecting a browser. */
const REDIRECT_URI = "http://127.0.0.1:9/speakwithagents/callback"

export const SIGN_IN_STEPS = ["pairing", "register", "decision", "token", "session", "write"] as const
export type SignInStep = typeof SIGN_IN_STEPS[number]

/** A sign-in step failed. `reason` never contains a token or the pairing code. */
export class T3SignInError extends Schema.TaggedError<T3SignInError>()("T3SignInError", {
  step: Schema.Literals(SIGN_IN_STEPS),
  reason: Schema.String
}) {
  override get message() {
    return `T3 sign-in failed at ${this.step}: ${this.reason}`
  }
}

export interface T3SignInOptions {
  readonly origin: string
  readonly access: T3Access
  /** The `t3` CLI (T3_BIN; default `t3` on PATH). */
  readonly t3Bin: string
  /** Passed to the CLI as `--base-dir` when set (T3_BASE_DIR), for a non-default T3 data directory. */
  readonly t3BaseDir: string | undefined
  readonly mcpTokenFile: string
  readonly wsBearerFile: string
}

/** `T3_BIN` and `T3_BASE_DIR`, read with the rest of the gateway configuration. */
export const T3CliConfig = Config.all({
  t3Bin: Config.String("T3_BIN").pipe(Config.withDefault("t3")),
  t3BaseDir: Config.String("T3_BASE_DIR").pipe(Config.option, Config.map(Option.getOrUndefined))
})

/** The sidecar next to each token file. No secrets. */
export class TokenMeta extends Schema.Class<TokenMeta>("TokenMeta")({
  issuedAt: Schema.String,
  expiresAt: Schema.String,
  label: Schema.String,
  /** The MCP token's access level, so a renewal keeps what the owner chose. */
  access: Schema.optionalKey(Schema.Literals(T3_ACCESS_LEVELS))
}) {}
const TokenMetaJson = Schema.fromJsonString(TokenMeta)

export const metaFileOf = (tokenFile: string) => `${tokenFile}.meta.json`

export interface SignInResult {
  readonly mcpExpiresAt: DateTime.Utc
  readonly wsExpiresAt: DateTime.Utc
}

// --- responses -----------------------------------------------------------------------------

const RegisterResponse = Schema.Struct({ client_id: Schema.String })
const DecisionResponse = Schema.Struct({ redirectTo: Schema.String })
const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  expires_in: Schema.Number,
  scope: Schema.optionalKey(Schema.String)
})
const PairingOutput = Schema.fromJsonString(Schema.Struct({ credential: Schema.String }))
/** The OAuth / T3 error fields worth showing; never the body itself (it could echo a secret). */
const ErrorBody = Schema.Struct({
  error: Schema.optionalKey(Schema.String),
  error_description: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String)
})

// --- helpers -------------------------------------------------------------------------------

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url")
const randomB64url = (n: number) => b64url(crypto.getRandomValues(new Uint8Array(n)))

/** Removes any secret that might have leaked into a message, and keeps it short. */
const scrub = (text: string, secrets: ReadonlyArray<Redacted.Redacted<string>>) => {
  let out = text
  for (const secret of secrets) {
    const value = Redacted.value(secret)
    if (value.length > 0) out = out.split(value).join("<redacted>")
  }
  // Anything token-shaped we do not know about yet (e.g. a CLI echoing a credential).
  out = out.replace(/[A-Za-z0-9_\-.~+=]{32,}/g, "<redacted>")
  out = out.replace(/\s+/g, " ").trim()
  return out.length > 200 ? `${out.slice(0, 200)}…` : out
}

/** Writes `files` atomically (temp file 0600, then rename), all or nothing as far as possible. */
const writePrivateFiles = Effect.fn("T3SignIn.write")(function*(files: ReadonlyArray<{ readonly path: string; readonly data: string }>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const fail = (e: { readonly message: string }) => new T3SignInError({ step: "write", reason: e.message })
  const suffix = `.tmp-${randomB64url(6)}`
  const temps = files.map((f) => ({ ...f, temp: `${f.path}${suffix}` }))
  const removeTemps = Effect.forEach(
    temps,
    (t) =>
      fs.exists(t.temp).pipe(
        Effect.flatMap((exists) => (exists ? fs.remove(t.temp) : Effect.void)),
        Effect.catch((e) => Effect.logWarning(`[t3-auth] could not remove ${t.temp}: ${e.message}`))
      ),
    { discard: true }
  )
  yield* Effect.gen(function*() {
    for (const dir of new Set(temps.map((t) => path.dirname(t.path)))) {
      yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 })
      yield* fs.chmod(dir, 0o700)
    }
    // Every temp file first: a failure here leaves the existing token files as they were.
    for (const t of temps) {
      yield* fs.writeFileString(t.temp, t.data, { mode: 0o600 })
      yield* fs.chmod(t.temp, 0o600)
    }
    for (const t of temps) yield* fs.rename(t.temp, t.path)
  }).pipe(Effect.mapError(fail), Effect.onError(() => removeTemps))
})

// --- sign-in -------------------------------------------------------------------------------

/**
 * Runs the whole sign-in and writes both token files and their sidecars. Requires the T3 server
 * at `origin` and the `t3` CLI of the same T3 installation (same user / data directory).
 */
export const signInToT3 = Effect.fn("T3SignIn.signIn")(function*(options: T3SignInOptions) {
  const http = yield* HttpClient.HttpClient
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const secrets: Array<Redacted.Redacted<string>> = []
  const fail = (step: SignInStep, reason: string) => new T3SignInError({ step, reason: scrub(reason, secrets) })
  yield* Effect.annotateCurrentSpan({ origin: options.origin, access: options.access })

  /** Runs `t3 <args>` and returns its stdout; a non-zero exit fails `step` with its stderr. */
  const runT3 = (step: SignInStep, args: ReadonlyArray<string>) =>
    Effect.scoped(Effect.gen(function*() {
      const baseDir = options.t3BaseDir ? ["--base-dir", options.t3BaseDir] : []
      const handle = yield* spawner.spawn(ChildProcess.make(options.t3Bin, [...args, ...baseDir]))
      const [stdout, stderr, code] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
        { concurrency: "unbounded" }
      )
      if (code !== 0) {
        const detail = stderr.trim().split("\n").at(-1) ?? ""
        return yield* fail(step, `\`${options.t3Bin} ${args.slice(0, 3).join(" ")}\` exited with ${code}${detail ? `: ${detail}` : ""}`)
      }
      return stdout
    })).pipe(
      Effect.catchTag("PlatformError", (e) => Effect.fail(fail(step, `could not run ${options.t3Bin}: ${e.message}`)))
    )

  /** POSTs and decodes a 2xx JSON response; anything else fails `step` without echoing the body. */
  const postJson = <A>(
    step: SignInStep,
    request: HttpClientRequest.HttpClientRequest,
    schema: Schema.Codec<A, unknown>
  ) =>
    Effect.gen(function*() {
      const res: HttpClientResponse.HttpClientResponse = yield* http.execute(request).pipe(
        Effect.mapError((e) => fail(step, `could not reach ${options.origin}: ${e.message}`))
      )
      const body = yield* res.json.pipe(Effect.orElseSucceed((): unknown => null))
      if (res.status < 200 || res.status >= 300) {
        const err = Schema.decodeUnknownOption(ErrorBody)(body)
        const why = Option.match(err, {
          onNone: () => "",
          onSome: (e) => [e.error, e.error_description ?? e.message].filter(Boolean).join(": ")
        })
        return yield* fail(step, `HTTP ${res.status}${why ? ` (${why})` : ""}`)
      }
      return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
        Effect.mapError(() => fail(step, "unexpected response from T3"))
      )
    })

  const url = (p: string) => new URL(p, options.origin).href
  const resource = url("/mcp")

  // 1. A one-time pairing code, which approves the sign-in without a browser.
  const pairingJson = yield* runT3("pairing", ["auth", "pairing", "create", "--json", "--ttl", PAIRING_TTL, "--label", T3_SESSION_LABEL])
  const pairing = Redacted.make(
    (yield* Schema.decodeUnknownEffect(PairingOutput)(pairingJson).pipe(
      Effect.mapError(() => fail("pairing", "`t3 auth pairing create --json` printed no credential"))
    )).credential
  )
  secrets.push(pairing)

  // 2. Dynamic client registration.
  const { client_id } = yield* postJson(
    "register",
    HttpClientRequest.post(url("/oauth/mcp/register")).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        client_name: T3_SESSION_LABEL,
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none"
      })
    ),
    RegisterResponse
  )

  // 3. PKCE, then the decision the /connect-agent page would post, approved with the pairing code.
  const verifier = Redacted.make(randomB64url(32))
  secrets.push(verifier)
  const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(Redacted.value(verifier))))
  const state = randomB64url(16)
  const { redirectTo } = yield* postJson(
    "decision",
    HttpClientRequest.post(url("/oauth/mcp/decision")).pipe(
      HttpClientRequest.bodyJsonUnsafe({
        authorization: {
          response_type: "code",
          client_id,
          redirect_uri: REDIRECT_URI,
          code_challenge: b64url(new Uint8Array(digest)),
          code_challenge_method: "S256",
          state,
          resource
        },
        decision: { _tag: "pairing-code", access: options.access, code: Redacted.value(pairing) }
      })
    ),
    DecisionResponse
  )
  const back = yield* Effect.try({
    try: () => new URL(redirectTo),
    catch: () => fail("decision", "T3 returned an invalid redirect")
  })
  const denied = back.searchParams.get("error")
  if (denied) return yield* fail("decision", `T3 refused the sign-in: ${denied}`)
  if (back.searchParams.get("state") !== state) return yield* fail("decision", "state mismatch in T3's redirect")
  const codeParam = back.searchParams.get("code")
  if (!codeParam) return yield* fail("decision", "no authorization code in T3's redirect")
  const code = Redacted.make(codeParam)
  secrets.push(code)

  // 4. Token exchange.
  const token = yield* postJson(
    "token",
    HttpClientRequest.post(url("/oauth/mcp/token")).pipe(
      HttpClientRequest.bodyUrlParams({
        grant_type: "authorization_code",
        code: Redacted.value(code),
        redirect_uri: REDIRECT_URI,
        client_id,
        code_verifier: Redacted.value(verifier),
        resource
      })
    ),
    TokenResponse
  )
  const mcpToken = Redacted.make(token.access_token)
  secrets.push(mcpToken)
  const issuedMs = yield* Clock.currentTimeMillis

  // 5. The WebSocket bearer.
  const wsRaw = (yield* runT3("session", [
    "auth",
    "session",
    "issue",
    "--token-only",
    "--ttl",
    WS_BEARER_TTL,
    "--label",
    T3_SESSION_LABEL
  ])).trim()
  if (wsRaw.length === 0 || /\s/.test(wsRaw)) {
    return yield* fail("session", "`t3 auth session issue --token-only` did not print a single token")
  }
  const wsToken = Redacted.make(wsRaw)
  secrets.push(wsToken)

  // 6. Both files and sidecars, only now.
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))
  const mcpExpiresMs = issuedMs + token.expires_in * 1000
  const wsExpiresMs = issuedMs + WS_BEARER_TTL_MS
  const meta = (expiresMs: number, access?: T3Access) =>
    Schema.encodeSync(TokenMetaJson)(
      new TokenMeta({
        issuedAt: iso(issuedMs),
        expiresAt: iso(expiresMs),
        label: T3_SESSION_LABEL,
        ...(access ? { access } : {})
      })
    )
  yield* writePrivateFiles([
    { path: options.mcpTokenFile, data: `${Redacted.value(mcpToken)}\n` },
    { path: metaFileOf(options.mcpTokenFile), data: `${meta(mcpExpiresMs, options.access)}\n` },
    { path: options.wsBearerFile, data: `${Redacted.value(wsToken)}\n` },
    { path: metaFileOf(options.wsBearerFile), data: `${meta(wsExpiresMs)}\n` }
  ])
  return { mcpExpiresAt: DateTime.makeUnsafe(mcpExpiresMs), wsExpiresAt: DateTime.makeUnsafe(wsExpiresMs) } satisfies SignInResult
})

// --- expiry --------------------------------------------------------------------------------

export type CredentialStatus =
  | { readonly _tag: "Missing"; readonly file: string }
  | { readonly _tag: "Unknown"; readonly file: string }
  | { readonly _tag: "Expires"; readonly file: string; readonly expiresAt: DateTime.Utc }

/** What we know about one token file's expiry, from its sidecar. */
export const credentialStatus = Effect.fn("T3SignIn.status")(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  const exists = yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))
  if (!exists) return { _tag: "Missing", file } satisfies CredentialStatus
  const meta = yield* fs.readFileString(metaFileOf(file)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(TokenMetaJson)),
    Effect.option
  )
  const expiresAt = Option.flatMap(meta, (m) => DateTime.make(m.expiresAt))
  return Option.match(expiresAt, {
    onNone: (): CredentialStatus => ({ _tag: "Unknown", file }),
    onSome: (at): CredentialStatus => ({ _tag: "Expires", file, expiresAt: DateTime.toUtc(at) })
  })
})

/** True when this credential is missing, of unknown age, or within `RENEW_BEFORE` of expiring. */
export const needsRenewal = (status: CredentialStatus, nowMs: number) =>
  status._tag !== "Expires" || DateTime.toEpochMillis(status.expiresAt) - nowMs <= Duration.toMillis(RENEW_BEFORE)

/** One line for `doctor` / logs: expiry date and days left, or what is wrong. No secrets. */
export const describeStatus = (label: string, status: CredentialStatus, nowMs: number) => {
  switch (status._tag) {
    case "Missing":
      return { ok: false, line: `${label}: missing (${status.file}); run connect-t3` }
    case "Unknown":
      return { ok: false, line: `${label}: expiry unknown, run connect-t3` }
    case "Expires": {
      const leftMs = DateTime.toEpochMillis(status.expiresAt) - nowMs
      const days = Math.floor(leftMs / Duration.toMillis(Duration.days(1)))
      const when = DateTime.formatIso(status.expiresAt)
      if (leftMs <= 0) return { ok: false, line: `${label}: EXPIRED at ${when}; run connect-t3` }
      if (leftMs <= Duration.toMillis(RENEW_BEFORE)) {
        return { ok: false, line: `${label}: expires ${when} (${days} days left, under 7); run connect-t3` }
      }
      return { ok: true, line: `${label}: expires ${when} (${days} days left)` }
    }
  }
}

/** The warning `serve` logs (at startup and daily) and `doctor` prints when renewal cannot run. */
export const UNMANAGED_WARNING =
  "T3 credentials have no recorded expiry or access level; run `swa-gateway connect-t3` once"

/** What the renewal loop should do with the current credential files. */
export type RenewalPlan =
  | { readonly _tag: "Fresh" }
  | { readonly _tag: "Due"; readonly access: T3Access; readonly detail: string }
  /** Not set up by `connect-t3` (or files missing): never sign in on our own, only warn. */
  | { readonly _tag: "Unmanaged"; readonly detail: string }

const readMeta = (file: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    return yield* fs.readFileString(metaFileOf(file)).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(TokenMetaJson)),
      Effect.option
    )
  })

/**
 * Decides whether to renew. The gateway does less, never more, when it does not know: it only
 * renews when both token files exist, both sidecars record an expiry, and the MCP sidecar records
 * the access level `connect-t3` was given, and then only at that level. Anything else (files
 * from before `connect-t3`, a missing file) is left untouched and reported.
 */
export const renewalPlan = Effect.fn("T3SignIn.renewalPlan")(function*(
  files: { readonly mcpTokenFile: string; readonly wsBearerFile: string },
  nowMs: number
) {
  const [mcp, ws] = yield* Effect.all([credentialStatus(files.mcpTokenFile), credentialStatus(files.wsBearerFile)])
  const detail = [describeStatus("MCP token", mcp, nowMs).line, describeStatus("WebSocket bearer", ws, nowMs).line].join("; ")
  const access = Option.flatMap(yield* readMeta(files.mcpTokenFile), (m) => Option.fromNullishOr(m.access))
  if (mcp._tag !== "Expires" || ws._tag !== "Expires" || Option.isNone(access)) {
    return { _tag: "Unmanaged", detail } satisfies RenewalPlan
  }
  if (!needsRenewal(mcp, nowMs) && !needsRenewal(ws, nowMs)) return { _tag: "Fresh" } satisfies RenewalPlan
  return { _tag: "Due", access: access.value, detail } satisfies RenewalPlan
})

/**
 * The running gateway's renewal loop: checks at startup and then daily. When the credentials are
 * due (within 7 days of expiring) it re-runs the sign-in at the access level recorded by
 * `connect-t3`; it never chooses an access level itself, and when there is no recorded expiry or
 * access level, or a file is missing, it leaves the files alone and logs `UNMANAGED_WARNING`.
 * A failed renewal is logged and retried (5 minutes, doubling, at most every 6 hours) and never
 * ends the loop. The T3 client re-reads both files on reconnect and after a 401/403, so a renewal
 * takes effect without a restart (the old tokens stay valid until they expire).
 */
export const renewT3SignInForever = (options: Omit<T3SignInOptions, "access">) =>
  Effect.gen(function*() {
    const check = Effect.gen(function*() {
      const plan = yield* renewalPlan(options, yield* Clock.currentTimeMillis)
      if (plan._tag === "Fresh") return
      if (plan._tag === "Unmanaged") return yield* Effect.logWarning(`[t3-auth] ${UNMANAGED_WARNING} (${plan.detail})`)
      yield* Effect.logInfo(`[t3-auth] renewing the T3 sign-in (${plan.access}): ${plan.detail}`)
      const result = yield* signInToT3({ ...options, access: plan.access }).pipe(
        Effect.tapError((e) => Effect.logWarning(`[t3-auth] ${e.message}; retrying later`)),
        Effect.retry({ schedule: Schedule.min([Schedule.exponential("5 minutes", 2), Schedule.spaced("6 hours")]) })
      )
      yield* Effect.logInfo(
        `[t3-auth] renewed the T3 sign-in (MCP token until ${DateTime.formatIso(result.mcpExpiresAt)}, WebSocket bearer until ${DateTime.formatIso(result.wsExpiresAt)})`
      )
    })
    yield* check.pipe(
      Effect.catchCause((cause) => Effect.logWarning("[t3-auth] renewal check failed", cause)),
      Effect.andThen(Effect.sleep(RENEW_CHECK_INTERVAL)),
      Effect.forever
    )
  }).pipe(Effect.withSpan("T3SignIn.renewLoop"))
