import { describe, expect, it } from "@effect/vitest"
import { AgentId } from "@swa/protocol"
import { Effect, Layer } from "effect"
import { HostRouter, HostRouterLive, sanitizeForSpeech } from "../src/t3/HostRouter.ts"
import { FakeT3ClientLayer, T3Client } from "../src/t3/T3Client.ts"

const workLayer = HostRouterLive({
  environment: "work",
  hostProjectId: undefined,
  hostThreadId: undefined,
  demoMode: true
}).pipe(Layer.provideMerge(FakeT3ClientLayer("work")))

describe("sanitizeForSpeech", () => {
  it("strips code diffs and file paths into attachments while keeping 1-2 short spoken sentences", () => {
    const raw = [
      "The auth refactor is done. All forty-two tests pass, though I changed the token format.",
      "```diff",
      "@@ -1,2 +1,2 @@",
      "-const token = randomHex();",
      "+const token = signToken(user);",
      "```",
      "Old sessions rewrite lazily on first use so nobody gets logged out.",
      "Modified: src/auth/session.ts, migrations/20261210_token.sql"
    ].join("\n")

    const out = sanitizeForSpeech(raw)
    expect(out.shortSpoken).not.toContain("```")
    expect(out.shortSpoken).not.toContain("src/auth/session.ts")
    expect(out.shortSpoken).not.toContain("signToken")
    expect(out.canExpandMore).toBe(true)
    expect(out.fullSpoken).toContain("Old sessions rewrite lazily")
    expect(out.attachments.map((a) => a.kind)).toEqual(["diff", "paths"])
  })
})

describe("HostRouter", () => {
  it.effect("executes zero-confirmation approval and returns an ActionReceipt", () =>
    Effect.gen(function*() {
      const t3 = yield* T3Client
      const router = yield* HostRouter
      const threads = yield* t3.listThreads()
      const agents = threads.map((t) => router.toAgentView(t, "work"))

      const result = yield* router.routeUtterance({
        heardText: "Approve George's migration",
        focusAgentId: null,
        agents
      })

      expect(result.receipt).not.toBeNull()
      expect(result.receipt?.kind).toBe("approved")
      expect(result.receipt?.agentName).toBe("George")
      expect(result.receipt?.heardText).toBe("Approve George's migration")
    }).pipe(Effect.provide(workLayer))
  )

  it.effect("interrupts a busy agent immediately when speaking to it and emits an interrupted receipt", () =>
    Effect.gen(function*() {
      const t3 = yield* T3Client
      const router = yield* HostRouter
      const threads = yield* t3.listThreads()
      const agents = threads.map((t) => router.toAgentView(t, "work"))

      const result = yield* router.routeUtterance({
        heardText: "Check the webhook idempotency headers first",
        focusAgentId: AgentId.make("thread-michael"),
        agents
      })

      expect(result.speaker).toBe("agent")
      expect(result.agent?.persona.name).toBe("Michael")
      expect(result.receipt?.kind).toBe("interrupted")
    }).pipe(Effect.provide(workLayer))
  )

  it.effect("expands the last agent update when user says More", () =>
    Effect.gen(function*() {
      const t3 = yield* T3Client
      const router = yield* HostRouter
      const threads = yield* t3.listThreads()
      const agents = threads.map((t) => router.toAgentView(t, "work"))

      const first = yield* router.routeUtterance({
        heardText: "What's George up to?",
        focusAgentId: null,
        agents
      })
      expect(first.speaker).toBe("agent")
      expect(first.narration.canExpandMore).toBe(true)

      const expanded = yield* router.routeUtterance({
        heardText: "More.",
        focusAgentId: null,
        agents
      })
      expect(expanded.speaker).toBe("agent")
      expect(expanded.narration.canExpandMore).toBe(false)
      expect(expanded.narration.shortSpoken.length).toBeGreaterThan(first.narration.shortSpoken.length)
    }).pipe(Effect.provide(workLayer))
  )
})
