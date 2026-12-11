import { describe, expect, it } from "@effect/vitest"
import { AgentId } from "@swa/protocol"
import { Effect, Layer } from "effect"
import { HOST_THREAD_TITLE, HostRouter, parseDirective, sanitizeForSpeech } from "../src/t3/HostRouter.ts"
import { DryRunT3ClientLayer, FakeT3ClientLayer, T3Client } from "../src/t3/T3Client.ts"
import { agentsFor, hostOptions, Recorder, recordingT3Layer, routerLayer } from "./helpers.ts"

const demoLayer = routerLayer(hostOptions())

const liveLayer = (recorder: Recorder) => routerLayer(hostOptions({ demoMode: false }), recordingT3Layer(recorder))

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

describe("parseDirective", () => {
  it("reads the JSON object out of the Host's reply", () => {
    expect(parseDirective('{"action":"route","agentId":"t1","message":"hi","spoken":"Sending."}')?.action).toBe("route")
    expect(parseDirective("Sure! {\"action\":\"host_reply\",\"spoken\":\"Hi\"}")?.spoken).toBe("Hi")
    expect(parseDirective("no json here")).toBeNull()
    expect(parseDirective('{"action":"delete_everything"}')).toBeNull()
  })
})

describe("HostRouter (deterministic)", () => {
  it.effect("executes zero-confirmation approval and returns an ActionReceipt", () =>
    Effect.gen(function*() {
      const router = yield* HostRouter
      const agents = yield* agentsFor("work")
      const result = yield* router.routeUtterance({
        heardText: "Okay, approve George, please.",
        focusAgentId: null,
        agents
      })
      expect(result.receipt?.kind).toBe("approved")
      expect(result.receipt?.agentName).toBe("George")
      expect(result.receipt?.heardText).toBe("Okay, approve George, please.")
    }).pipe(Effect.provide(demoLayer))
  )

  it.effect("expands the last agent update when user says More", () =>
    Effect.gen(function*() {
      const router = yield* HostRouter
      const agents = yield* agentsFor("work")
      const first = yield* router.routeUtterance({ heardText: "What's George up to?", focusAgentId: null, agents })
      expect(first.speaker).toBe("agent")
      expect(first.narration.canExpandMore).toBe(true)

      const expanded = yield* router.routeUtterance({ heardText: "More.", focusAgentId: null, agents })
      expect(expanded.speaker).toBe("agent")
      expect(expanded.narration.canExpandMore).toBe(false)
      expect(expanded.narration.shortSpoken.length).toBeGreaterThan(first.narration.shortSpoken.length)
    }).pipe(Effect.provide(demoLayer))
  )
})

describe("HostRouter (focused agent)", () => {
  it.effect("sends straight to a focused busy agent with mode restart and never consults the Host", () => {
    const recorder = new Recorder()
    return Effect.gen(function*() {
      const router = yield* HostRouter
      const agents = yield* agentsFor("work")
      const result = yield* router.routeUtterance({
        heardText: "Check the webhook idempotency headers first",
        focusAgentId: AgentId.make("thread-michael"),
        agents
      })
      expect(result.agent?.persona.name).toBe("Michael")
      expect(result.receipt?.kind).toBe("interrupted")
      expect(result.awaitReply?.threadId).toBe("thread-michael")
      expect(recorder.sent).toEqual([
        { threadId: "thread-michael", message: "Check the webhook idempotency headers first", mode: "restart" }
      ])
      expect(recorder.launched).not.toContain(HOST_THREAD_TITLE)
    }).pipe(Effect.provide(liveLayer(recorder)))
  })

  it.effect("approves a focused agent's pending approval without the Host", () => {
    const recorder = new Recorder()
    return Effect.gen(function*() {
      const router = yield* HostRouter
      const agents = yield* agentsFor("work")
      const result = yield* router.routeUtterance({
        heardText: "Yes, go ahead.",
        focusAgentId: AgentId.make("thread-george"),
        agents
      })
      expect(result.receipt?.kind).toBe("approved")
      expect(result.receipt?.agentName).toBe("George")
      expect(recorder.sent).toEqual([])
      expect(recorder.launched).toEqual([])
    }).pipe(Effect.provide(liveLayer(recorder)))
  })

  it.effect("stops only the focused agent", () => {
    const recorder = new Recorder()
    return Effect.gen(function*() {
      const router = yield* HostRouter
      const agents = yield* agentsFor("work")
      const result = yield* router.routeUtterance({
        heardText: "Stop.",
        focusAgentId: AgentId.make("thread-michael"),
        agents
      })
      expect(result.receipt?.kind).toBe("interrupted")
      expect(result.receipt?.agentId).toBe("thread-michael")
      expect(result.narration.shortSpoken).toBe("Stopped Michael.")
      expect(recorder.sent).toEqual([])
    }).pipe(Effect.provide(liveLayer(recorder)))
  })

  it.effect("stopping an agent T3 says is not running claims nothing: no receipt, no 'Stopped'", () => {
    const recorder = new Recorder()
    return Effect.gen(function*() {
      const router = yield* HostRouter
      const agents = yield* agentsFor("work")
      // Emma's thread is in error: T3 reports no active run.
      const result = yield* router.routeUtterance({ heardText: "Stop.", focusAgentId: AgentId.make("thread-emma"), agents })
      expect(result.receipt).toBeNull()
      expect(result.narration.shortSpoken).toBe("Emma wasn't running anything.")
    }).pipe(Effect.provide(liveLayer(recorder)))
  })
})

describe("HostRouter (Host thread)", () => {
  it.effect("creates the Host once, waits for its run, and speaks its answer; explicit commands skip it", () => {
    const recorder = new Recorder()
    recorder.hostReply =
      '{"action":"route","agentId":"thread-emma","message":"Retry the SSO redirect","spoken":"Passing that to Emma."}'
    return Effect.gen(function*() {
      const router = yield* HostRouter
      const agents = yield* agentsFor("work")
      const first = yield* router.routeUtterance({ heardText: "Tell Emma to retry the redirect", focusAgentId: null, agents })
      expect(first.receipt?.agentId).toBe("thread-emma")
      // The agent gets what the user said, not the Host model's rewording, and the Host is not asked.
      expect(recorder.sent).toEqual([{ threadId: "thread-emma", message: "retry the redirect", mode: "restart" }])

      recorder.hostReply = '{"action":"host_reply","agentId":null,"message":"","spoken":"Emma is on it."}'
      const second = yield* router.routeUtterance({ heardText: "What is everyone doing?", focusAgentId: null, agents })
      expect(second.narration.shortSpoken).toBe("Emma is on it.")
      yield* router.routeUtterance({ heardText: "How is it going?", focusAgentId: null, agents })
      expect(recorder.launched.filter((t) => t === HOST_THREAD_TITLE)).toHaveLength(1)
      const hostSends = recorder.sent.filter((s) => s.message.includes("Never use tools"))
      expect(hostSends).toHaveLength(2)
    }).pipe(Effect.provide(liveLayer(recorder)))
  })

  it.effect("falls back and says the Host was slow when its run does not finish in time", () => {
    const recorder = new Recorder()
    recorder.hostTimesOut = true
    return Effect.gen(function*() {
      const router = yield* HostRouter
      const agents = yield* agentsFor("work")
      const result = yield* router.routeUtterance({ heardText: "What is everyone working on?", focusAgentId: null, agents })
      expect(result.speaker).toBe("host")
      expect(result.narration.shortSpoken).toMatch(/^The Host was slow/)
      expect(result.narration.shortSpoken).toContain("George")
    }).pipe(Effect.provide(liveLayer(recorder)))
  })
})

describe("DryRunT3ClientLayer", () => {
  it.effect("skips actions on real threads but allows smoke threads", () =>
    Effect.gen(function*() {
      const t3 = yield* T3Client
      const skipped = yield* t3.sendMessage({ threadId: AgentId.make("thread-michael"), message: "hi", mode: "restart" })
      expect(skipped.runId).toBe("")
      expect((yield* t3.readThreadMessages(AgentId.make("thread-michael"))).length).toBe(0)

      const smoke = yield* t3.launchThread({ projectId: "proj-work", title: "SWA smoke dry run", message: "hello" })
      const sent = yield* t3.sendMessage({ threadId: smoke, message: "again", mode: "restart" })
      expect(sent.runId).not.toBe("")

      const fake = yield* t3.launchThread({ projectId: "proj-work", title: "Real work", message: "hello" })
      expect(fake.startsWith("dry-run-")).toBe(true)
    }).pipe(Effect.provide(DryRunT3ClientLayer.pipe(Layer.provide(FakeT3ClientLayer("work")))))
  )
})
