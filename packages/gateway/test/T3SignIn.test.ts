/**
 * `connect-t3` and its renewal, against a fake T3 server (HttpClient) and a fake `t3` CLI
 * (ChildProcessSpawner). Files are real, in a temporary directory.
 */
import { createHash } from "node:crypto"
import { BunServices } from "@effect/platform-bun"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, Fiber, FileSystem, Layer, Logger, Sink, Stream } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import {
  credentialStatus,
  describeStatus,
  metaFileOf,
  renewalPlan,
  renewT3SignInForever,
  type SignInStep,
  signInToT3,
  T3_SESSION_LABEL,
  type T3SignInOptions,
  UNMANAGED_WARNING
} from "../src/auth/T3SignIn.ts"

// Token-shaped, like T3's (long base64url).
const PAIRING_CODE = "pairingSECRET_q8Zr3vX1Kc7mN2pL5tY9"
const AUTH_CODE = "authcodeSECRET_Hd4Jf8Ws2Bn6Qe1Ru5Ty"
const MCP_TOKEN = "mcptokenSECRET_Lp3Xk9Vm2Cz7Ga5Ns1Dw4Fh"
const WS_TOKEN = "wsbearerSECRET_Tr6Yb2Mq8Uj4Ko1Ix7Ev3Pc"
const SECRETS = [PAIRING_CODE, AUTH_CODE, MCP_TOKEN, WS_TOKEN]
const THIRTY_DAYS_S = 30 * 24 * 3600

/** What the fakes saw, and which step should fail. */
class FakeT3 {
  failAt: SignInStep | null = null
  signIns = 0
  readonly commands: Array<ReadonlyArray<string>> = []
  readonly requests: Array<{ readonly path: string; readonly body: string }> = []

  readonly http = HttpClient.make((request, url) =>
    Effect.sync(() => {
      const body = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
      this.requests.push({ path: url.pathname, body })
      const respond = (status: number, json: unknown) =>
        HttpClientResponse.fromWeb(request, new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } }))
      const step = url.pathname.split("/").at(-1)
      // A failing T3 echoes the secret it was sent: the error must not.
      if (step === this.failAt) return respond(400, { error: "invalid_grant", error_description: `bad ${PAIRING_CODE}` })
      switch (step) {
        case "register":
          return respond(201, { client_id: "client-1" })
        case "decision": {
          const parsed = JSON.parse(body) as { authorization: { state: string; redirect_uri: string }; decision: { code: string } }
          if (parsed.decision.code !== PAIRING_CODE) return respond(403, { error: "bad pairing code" })
          const back = new URL(parsed.authorization.redirect_uri)
          back.searchParams.set("code", AUTH_CODE)
          back.searchParams.set("state", parsed.authorization.state)
          return respond(200, { redirectTo: back.href })
        }
        case "token": {
          const form = new URLSearchParams(body)
          const decision = JSON.parse(this.requests.findLast((r) => r.path.endsWith("/decision"))!.body) as {
            authorization: { code_challenge: string }
          }
          const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url")
          if (form.get("code") !== AUTH_CODE || challenge !== decision.authorization.code_challenge) {
            return respond(400, { error: "invalid_grant" })
          }
          this.signIns += 1
          return respond(200, { access_token: MCP_TOKEN, expires_in: THIRTY_DAYS_S, scope: "mcp" })
        }
        default:
          return respond(404, {})
      }
    })
  )

  readonly spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const args: ReadonlyArray<string> = command._tag === "StandardCommand" ? command.args.map((a) => (typeof a === "string" ? a : "<redacted>")) : []
      this.commands.push(args)
      const isPairing = args[1] === "pairing"
      const fails = (isPairing && this.failAt === "pairing") || (!isPairing && this.failAt === "session")
      const stdout = isPairing ? JSON.stringify({ credential: PAIRING_CODE, expiresAt: "later" }) : `${WS_TOKEN}\n`
      const bytes = (s: string) => Stream.succeed(new TextEncoder().encode(s))
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(fails ? 1 : 0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(fails ? 1 : 0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: fails ? Stream.empty : bytes(stdout),
        stderr: fails ? bytes(`error: could not reach the server (token ${WS_TOKEN})\n`) : Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void)
      })
    })
  )

  readonly layer = Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, this.http),
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, this.spawner)
  )
}

/** Every log line, to check that no secret is ever logged. */
const captureLogs = (into: Array<string>) =>
  Logger.layer([Logger.make(({ cause, message }) => void into.push(`${String(message)} ${Cause.pretty(cause)}`))])

const withDir = <A, E, R>(f: (dir: string, options: T3SignInOptions) => Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "swa-t3-signin-" })
    return yield* f(dir, {
      origin: "http://127.0.0.1:3999",
      access: "full-access",
      t3Bin: "t3",
      t3BaseDir: undefined,
      mcpTokenFile: `${dir}/creds/t3-mcp-token`,
      wsBearerFile: `${dir}/creds/t3-ws-bearer`
    })
  })

const modeOf = (path: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    return (yield* fs.stat(path)).mode & 0o777
  })

describe("connect-t3 sign-in", () => {
  it.effect("writes both tokens 0600 in a 0700 directory, with sidecars and the T3 label", () => {
    const t3 = new FakeT3()
    const logs: Array<string> = []
    return withDir((dir, options) =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const result = yield* signInToT3(options)
        expect((yield* fs.readFileString(options.mcpTokenFile)).trim()).toBe(MCP_TOKEN)
        expect((yield* fs.readFileString(options.wsBearerFile)).trim()).toBe(WS_TOKEN)
        for (const f of [options.mcpTokenFile, options.wsBearerFile, metaFileOf(options.mcpTokenFile)]) {
          expect(yield* modeOf(f)).toBe(0o600)
        }
        expect(yield* modeOf(`${dir}/creds`)).toBe(0o700)
        const meta = JSON.parse(yield* fs.readFileString(metaFileOf(options.mcpTokenFile)))
        expect(meta).toEqual({
          issuedAt: "1970-01-01T00:00:00.000Z",
          expiresAt: "1970-01-31T00:00:00.000Z",
          label: T3_SESSION_LABEL,
          access: "full-access"
        })
        expect(JSON.stringify(meta)).not.toMatch(/SECRET/)
        expect(Object.keys(JSON.parse(yield* fs.readFileString(metaFileOf(options.wsBearerFile))))).not.toContain("access")
        expect(result.mcpExpiresAt.epochMilliseconds).toBe(THIRTY_DAYS_S * 1000)
        // No temp files left behind.
        expect((yield* fs.readDirectory(`${dir}/creds`)).sort()).toEqual(
          ["t3-mcp-token", "t3-mcp-token.meta.json", "t3-ws-bearer", "t3-ws-bearer.meta.json"]
        )
        // Both CLI calls carry the label; the bearer is issued token-only.
        expect(t3.commands.map((c) => c.slice(0, 3).join(" "))).toEqual(["auth pairing create", "auth session issue"])
        expect(t3.commands.every((c) => c.includes(T3_SESSION_LABEL))).toBe(true)
        expect(t3.commands[1]).toContain("--token-only")
        expect(logs.join("\n")).not.toMatch(/SECRET/)
      })
    ).pipe(Effect.scoped, Effect.provide(t3.layer), Effect.provide(captureLogs(logs)), Effect.provide(BunServices.layer))
  })

  for (const step of ["pairing", "register", "decision", "token", "session"] as const) {
    it.effect(`a failure at ${step} is a typed error and leaves the existing tokens untouched`, () => {
      const t3 = new FakeT3()
      const logs: Array<string> = []
      return withDir((_, options) =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(`${_}/creds`, { recursive: true })
          yield* fs.writeFileString(options.mcpTokenFile, "old-mcp\n")
          yield* fs.writeFileString(options.wsBearerFile, "old-ws\n")
          t3.failAt = step
          const exit = yield* signInToT3(options).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined
          const failure = error && error._tag === "Some" ? error.value : undefined
          expect(failure?._tag).toBe("T3SignInError")
          expect(failure?.step).toBe(step)
          const shown = `${failure?.message} ${JSON.stringify(failure)} ${logs.join(" ")}`
          for (const secret of SECRETS) expect(shown).not.toContain(secret)
          expect(yield* fs.readFileString(options.mcpTokenFile)).toBe("old-mcp\n")
          expect(yield* fs.readFileString(options.wsBearerFile)).toBe("old-ws\n")
          expect(yield* fs.exists(metaFileOf(options.mcpTokenFile))).toBe(false)
        })
      ).pipe(Effect.scoped, Effect.provide(t3.layer), Effect.provide(captureLogs(logs)), Effect.provide(BunServices.layer))
    })
  }

  it.effect("doctor lines: unknown without a sidecar, a warning under 7 days", () =>
    withDir((dir, options) =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        expect(describeStatus("T3 MCP token", yield* credentialStatus(options.mcpTokenFile), 0).line).toMatch(/missing/)
        yield* fs.makeDirectory(`${dir}/creds`, { recursive: true })
        yield* fs.writeFileString(options.mcpTokenFile, "legacy\n")
        expect(describeStatus("T3 MCP token", yield* credentialStatus(options.mcpTokenFile), 0).line).toBe(
          "T3 MCP token: expiry unknown, run connect-t3"
        )
        yield* fs.writeFileString(
          metaFileOf(options.mcpTokenFile),
          JSON.stringify({ issuedAt: "1970-01-01T00:00:00.000Z", expiresAt: "1970-01-06T00:00:00.000Z", label: "x" })
        )
        const soon = describeStatus("T3 MCP token", yield* credentialStatus(options.mcpTokenFile), 0)
        expect(soon.ok).toBe(false)
        expect(soon.line).toMatch(/1970-01-06.*5 days left, under 7/)
      })
    ).pipe(Effect.scoped, Effect.provide(BunServices.layer)))
})

describe("renewal while serving", () => {
  /** Real file I/O finishes on the real clock; give it a moment between TestClock steps. */
  const settle = Effect.promise(() => new Promise((r) => setTimeout(r, 50)))

  it.effect("renews at 7 days before expiry, not before, keeping the recorded access level", () => {
    const t3 = new FakeT3()
    const logs: Array<string> = []
    return withDir((dir, options) =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${dir}/creds`, { recursive: true })
        const meta = (access?: string) =>
          JSON.stringify({ issuedAt: "1970-01-01T00:00:00.000Z", expiresAt: "1970-01-09T00:00:00.000Z", label: "x", ...(access ? { access } : {}) })
        yield* fs.writeFileString(options.mcpTokenFile, "old-mcp\n")
        yield* fs.writeFileString(metaFileOf(options.mcpTokenFile), meta("approval-required"))
        yield* fs.writeFileString(options.wsBearerFile, "old-ws\n")
        yield* fs.writeFileString(metaFileOf(options.wsBearerFile), meta())

        const loop = yield* Effect.forkChild(renewT3SignInForever(options))
        yield* settle
        expect(t3.signIns).toBe(0) // 8 days left at startup
        yield* TestClock.adjust("23 hours")
        yield* settle
        expect(t3.signIns).toBe(0) // still more than 7 days left
        yield* TestClock.adjust("1 hour")
        yield* settle
        expect(t3.signIns).toBe(1) // the daily check at exactly 7 days left
        expect((yield* fs.readFileString(options.mcpTokenFile)).trim()).toBe(MCP_TOKEN)
        const decision = JSON.parse(t3.requests.find((r) => r.path.endsWith("/decision"))!.body)
        expect(decision.decision.access).toBe("approval-required")
        // Renewed for 30 days: the next daily check does nothing.
        yield* TestClock.adjust("1 day")
        yield* settle
        expect(t3.signIns).toBe(1)
        yield* Fiber.interrupt(loop)
        expect(logs.join("\n")).not.toMatch(/SECRET/)
      })
    ).pipe(Effect.scoped, Effect.provide(t3.layer), Effect.provide(captureLogs(logs)), Effect.provide(BunServices.layer))
  })

  /** Existing credentials expiring `days` after time 0, with or without a recorded access level. */
  const writeCredentials = (options: T3SignInOptions, days: number, access?: string) =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      yield* fs.makeDirectory(options.mcpTokenFile.replace(/\/[^/]+$/, ""), { recursive: true })
      const meta = (withAccess: boolean) =>
        JSON.stringify({
          issuedAt: "1970-01-01T00:00:00.000Z",
          expiresAt: new Date(days * 86_400_000).toISOString(),
          label: "x",
          ...(withAccess && access ? { access } : {})
        })
      yield* fs.writeFileString(options.mcpTokenFile, "old-mcp\n")
      yield* fs.writeFileString(metaFileOf(options.mcpTokenFile), meta(true))
      yield* fs.writeFileString(options.wsBearerFile, "old-ws\n")
      yield* fs.writeFileString(metaFileOf(options.wsBearerFile), meta(false))
    })

  it.effect("a failed renewal is logged and retried, never ending the loop", () => {
    const t3 = new FakeT3()
    const logs: Array<string> = []
    return withDir((_, options) =>
      Effect.gen(function*() {
        yield* writeCredentials(options, 2, "read-only") // due at startup
        t3.failAt = "token"
        const loop = yield* Effect.forkChild(renewT3SignInForever(options))
        yield* settle
        expect(logs.some((l) => l.includes("T3 sign-in failed at token: HTTP 400"))).toBe(true)
        expect(t3.signIns).toBe(0)
        t3.failAt = null
        yield* TestClock.adjust("10 minutes")
        yield* settle
        expect(t3.signIns).toBe(1)
        const decision = JSON.parse(t3.requests.findLast((r) => r.path.endsWith("/decision"))!.body)
        expect(decision.decision.access).toBe("read-only")
        expect(loop.pollUnsafe()).toBeUndefined() // still running
        yield* Fiber.interrupt(loop)
        expect(logs.join("\n")).not.toMatch(/SECRET/)
      })
    ).pipe(Effect.scoped, Effect.provide(t3.layer), Effect.provide(captureLogs(logs)), Effect.provide(BunServices.layer))
  })

  /** Runs the loop for two daily checks and returns how many sign-ins and warnings it made. */
  const twoDays = (options: T3SignInOptions, t3: FakeT3, logs: Array<string>) =>
    Effect.gen(function*() {
      const loop = yield* Effect.forkChild(renewT3SignInForever(options))
      yield* settle
      yield* TestClock.adjust("1 day")
      yield* settle
      yield* Fiber.interrupt(loop)
      return { signIns: t3.signIns, warnings: logs.filter((l) => l.includes(UNMANAGED_WARNING)).length }
    })

  for (
    const [name, setup] of [
      ["files from before connect-t3 (no sidecars)", (o: T3SignInOptions) =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(o.mcpTokenFile.replace(/\/[^/]+$/, ""), { recursive: true })
          yield* fs.writeFileString(o.mcpTokenFile, "old-mcp\n")
          yield* fs.writeFileString(o.wsBearerFile, "old-ws\n")
        })],
      ["sidecars without an access level, even when due", (o: T3SignInOptions) => writeCredentials(o, 1)],
      ["a missing token file", (o: T3SignInOptions) =>
        Effect.gen(function*() {
          yield* writeCredentials(o, 1, "full-access")
          const fs = yield* FileSystem.FileSystem
          yield* fs.remove(o.wsBearerFile)
        })]
    ] as const
  ) {
    it.effect(`never signs in on its own with ${name}: warns at startup and daily, files untouched`, () => {
      const t3 = new FakeT3()
      const logs: Array<string> = []
      return withDir((_, options) =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          yield* setup(options)
          const before = yield* fs.readFileString(options.mcpTokenFile)
          const { signIns, warnings } = yield* twoDays(options, t3, logs)
          expect(signIns).toBe(0)
          expect(t3.commands).toEqual([])
          expect(t3.requests).toEqual([])
          expect(warnings).toBe(2)
          expect(yield* fs.readFileString(options.mcpTokenFile)).toBe(before)
        })
      ).pipe(Effect.scoped, Effect.provide(t3.layer), Effect.provide(captureLogs(logs)), Effect.provide(BunServices.layer))
    })
  }

  it.effect("doctor's renewal line matches what serve would do", () =>
    withDir((_, options) =>
      Effect.gen(function*() {
        expect((yield* renewalPlan(options, 0))._tag).toBe("Unmanaged")
        yield* writeCredentials(options, 20, "approval-required")
        expect((yield* renewalPlan(options, 0))._tag).toBe("Fresh")
        const due = yield* renewalPlan(options, 14 * 86_400_000)
        expect(due).toMatchObject({ _tag: "Due", access: "approval-required" })
      })
    ).pipe(Effect.scoped, Effect.provide(BunServices.layer)))
})
