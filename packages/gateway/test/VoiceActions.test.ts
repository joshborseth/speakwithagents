/**
 * Every Host directive action (route, approve, decline, answer, interrupt, start, more,
 * host_reply) traced to the exact T3 call it makes, against the Fake T3 layer with the Host
 * thread scripted. Also the failure paths and the owner's speech rules.
 */
import { describe, expect, it } from "@effect/vitest"
import { AgentId, type Environment, GatewayUnavailable, SpeechError } from "@swa/protocol"
import { Effect, Exit, Layer, Ref } from "effect"
import { HOST_THREAD_TITLE, HostRouter, type HostRouteResult } from "../src/t3/HostRouter.ts"
import { FakeT3ClientLayer, T3Client, type T3ProjectSummary } from "../src/t3/T3Client.ts"
import { agentsFor, hostOptions, routerLayer } from "./helpers.ts"

interface Call {
  readonly op: string
  readonly args: Record<string, unknown>
}

/** Scripts the Host thread and records every T3 call the router makes. */
class Script {
  readonly calls: Array<Call> = []
  /** The Host's reply for a prompt (the prompt ends with `User said: "..."`). */
  hostReply: (heard: string) => string = () => '{"action":"host_reply","agentId":null,"message":"","spoken":"Okay."}'
  hostWait: { status: string; timedOut: boolean } = { status: "completed", timedOut: false }
  projects: ReadonlyArray<T3ProjectSummary> | undefined = undefined
  fail: Partial<Record<string, string>> = {}
  /** Fail the next N Host sends with this reason (e.g. the Host thread was deleted). */
  hostSendFailures: Array<string> = []
  ops = (op: string) => this.calls.filter((c) => c.op === op)
  hostOps = (op: string) => this.calls.filter((c) => c.op === op && c.args.host === true)
  agentOps = (op: string) => this.calls.filter((c) => c.op === op && c.args.host !== true)
}

const scriptedT3 = (script: Script, environment: Environment) =>
  Layer.effect(
    T3Client,
    Effect.gen(function*() {
      const inner = yield* T3Client
      const hostIds = yield* Ref.make<ReadonlySet<string>>(new Set())
      const replies = yield* Ref.make<ReadonlyMap<string, { runId: string; text: string }>>(new Map())
      const runCounter = yield* Ref.make(0)
      const isHost = (id: string) => Effect.map(Ref.get(hostIds), (s) => s.has(id))
      const guard = <A>(op: string, run: Effect.Effect<A, GatewayUnavailable>) => {
        const reason = script.fail[op]
        return reason ? Effect.fail(new GatewayUnavailable({ reason })) : run
      }
      const service: T3Client["Service"] = {
        ...inner,
        listProjects: () => {
          script.calls.push({ op: "listProjects", args: {} })
          return guard("listProjects", script.projects ? Effect.succeed(script.projects) : inner.listProjects())
        },
        launchThread: (args) =>
          Effect.gen(function*() {
            const host = args.title === HOST_THREAD_TITLE
            script.calls.push({ op: "launchThread", args: { ...args, host } })
            const id = yield* guard("launchThread", inner.launchThread(args))
            if (host) yield* Ref.update(hostIds, (s) => new Set(s).add(id))
            return id
          }),
        sendMessage: (args) =>
          Effect.gen(function*() {
            const host = yield* isHost(args.threadId)
            script.calls.push({ op: "sendMessage", args: { ...args, host } })
            if (!host) return yield* guard("sendMessage", inner.sendMessage(args))
            const failureReason = script.hostSendFailures.shift()
            if (failureReason) return yield* Effect.fail(new GatewayUnavailable({ reason: failureReason }))
            const heard = args.message.match(/User said: "([\s\S]*)"$/)?.[1] ?? ""
            const n = yield* Ref.updateAndGet(runCounter, (x) => x + 1)
            const runId = `host-run-${n}`
            yield* Ref.update(replies, (m) => new Map(m).set(runId, { runId, text: script.hostReply(heard) }))
            return { runId }
          }),
        waitForRun: (args) =>
          Effect.gen(function*() {
            const host = yield* isHost(args.threadId)
            script.calls.push({ op: "waitForRun", args: { ...args, host } })
            return host ? script.hostWait : yield* inner.waitForRun(args)
          }),
        readThreadMessages: (threadId, limit) =>
          Effect.gen(function*() {
            if (!(yield* isHost(threadId))) return yield* inner.readThreadMessages(threadId, limit)
            // Every reply so far, oldest first, like T3's newest-window read.
            return [...(yield* Ref.get(replies)).values()].map((r, i) => ({
              id: `h-${i}`,
              role: "assistant" as const,
              text: r.text,
              createdAtMs: i,
              runId: r.runId
            }))
          }),
        interruptThread: (threadId, reason) =>
          Effect.gen(function*() {
            const host = yield* isHost(threadId)
            script.calls.push({ op: "interruptThread", args: { threadId, reason, host } })
            return yield* guard("interruptThread", inner.interruptThread(threadId, reason))
          }),
        answerQuestion: (args) => {
          script.calls.push({ op: "answerQuestion", args: { ...args } })
          return guard("answerQuestion", inner.answerQuestion(args))
        },
        respondApproval: (args) => {
          script.calls.push({ op: "respondApproval", args: { ...args } })
          return guard("respondApproval", inner.respondApproval(args))
        }
      }
      return service
    })
  ).pipe(Layer.provide(FakeT3ClientLayer(environment)))

const hostLayer = (script: Script, environment: Environment = "work") =>
  routerLayer(hostOptions({ demoMode: false, environment }), scriptedT3(script, environment))

/** The listing the gateway would pass in (environment comes from the Fake's seeds). */
const currentAgents = Effect.gen(function*() {
  const t3 = yield* T3Client
  const threads = yield* t3.listThreads()
  const env: Environment = threads.some((t) => t.projectId === "proj-personal") ? "personal" : "work"
  return yield* agentsFor(env)
})

const say = (heardText: string, focus: string | null = null) =>
  Effect.gen(function*() {
    const router = yield* HostRouter
    const agents = yield* currentAgents
    return yield* router.routeUtterance({ heardText, focusAgentId: focus ? AgentId.make(focus) : null, agents })
  })

const directive = (d: Record<string, unknown>) =>
  JSON.stringify({ agentId: null, message: "", spoken: "", title: "", project: "", ...d })

/** The owner's rules for anything spoken: 1-3 sentences, no code, diffs, paths, links or markdown. */
const expectSpeakable = (text: string) => {
  expect(text.length).toBeGreaterThan(0)
  expect(text).not.toMatch(/```|`|\*\*|^#|\]\(|https?:\/\/|www\.|\b\w+\/\w+\.\w{1,5}\b|@@|\{|\}|=>|;$/m)
  const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z0-9])/).filter(Boolean)
  expect(sentences.length).toBeGreaterThanOrEqual(1)
  expect(sentences.length).toBeLessThanOrEqual(3)
}

const expectResultSpeakable = (r: HostRouteResult) => expectSpeakable(r.narration.shortSpoken)

describe("voice actions through the Host thread", () => {
  it.effect("route: sends the Host's message to the named agent and awaits that run", () => {
    const script = new Script()
    script.hostReply = () =>
      directive({ action: "route", agentId: "thread-emma", message: "Retry the SSO redirect", spoken: "Passing that on." })
    return Effect.gen(function*() {
      const r = yield* say("Tell Emma to retry the redirect")
      expect(script.agentOps("sendMessage").map((c) => c.args)).toEqual([
        { threadId: "thread-emma", message: "Retry the SSO redirect", mode: "restart", host: false }
      ])
      expect(r.receipt?.kind).toBe("sent")
      expect(r.receipt?.agentId).toBe("thread-emma")
      expect(r.receipt?.agentName).toBe("Emma")
      expect(r.receipt?.heardText).toBe("Tell Emma to retry the redirect")
      expect(r.receipt?.summary).toBe("Sent to Emma · SSO login redirect")
      expect(r.narration.shortSpoken).toBe("Sent to Emma.")
      expect(r.awaitReply?.threadId).toBe("thread-emma")
      expect(r.awaitReply?.runId).toMatch(/^run-/)
      // The Host is asked with a fresh context so earlier utterances never leak into its answer.
      expect(script.hostOps("sendMessage")[0]?.args).toMatchObject({ mode: "restart", freshContext: true })
      expectResultSpeakable(r)
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("route to a busy agent interrupts it (restart) and says so", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "route", agentId: "thread-michael", message: "Check the headers first" })
    return Effect.gen(function*() {
      const r = yield* say("Tell Michael to check the headers first")
      expect(script.agentOps("sendMessage")[0]?.args).toMatchObject({ threadId: "thread-michael", mode: "restart" })
      expect(r.receipt?.kind).toBe("interrupted")
      expect(r.receipt?.summary).toBe("Interrupted & sent to Michael · Billing webhook fix")
      expect(r.narration.shortSpoken).toBe("Interrupted Michael and passed that on.")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("approve: answers the pending approval with accept, by request id", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "approve", agentId: "thread-george", spoken: "Approved, George is running it." })
    return Effect.gen(function*() {
      const r = yield* say("Approve George's migration")
      expect(script.ops("respondApproval").map((c) => c.args)).toEqual([
        { threadId: "thread-george", requestId: "req-george-1", decision: "accept" }
      ])
      expect(r.receipt?.kind).toBe("approved")
      expect(r.receipt?.summary).toBe("Approved · George (Auth refactor)")
      expect(r.narration.shortSpoken).toBe("Approved, George is running it.")
      expect(r.awaitReply).toEqual({ threadId: "thread-george", runId: "run-g-1" })
      expect(script.agentOps("sendMessage")).toEqual([])
      expectResultSpeakable(r)
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("decline: answers the pending approval with decline", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "decline", agentId: "thread-george" })
    return Effect.gen(function*() {
      const r = yield* say("No, don't let George run the migration")
      expect(script.ops("respondApproval").map((c) => c.args.decision)).toEqual(["decline"])
      expect(r.receipt?.summary).toBe("Declined · George (Auth refactor)")
      expect(r.narration.shortSpoken).toBe("Declined for George.")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("approve with no agent named acts on the only agent awaiting an approval", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "approve" })
    return Effect.gen(function*() {
      const r = yield* say("Approve it")
      expect(script.ops("respondApproval").map((c) => c.args.threadId)).toEqual(["thread-george"])
      expect(r.receipt?.kind).toBe("approved")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("answer: sends the answer to the pending question", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "answer", agentId: "thread-puck", message: "Weekly forecast" })
    return Effect.gen(function*() {
      const r = yield* say("Tell Puck to go with the weekly forecast")
      expect(script.ops("answerQuestion").map((c) => c.args)).toEqual([
        { threadId: "thread-puck", requestId: "req-puck-1", answer: "Weekly forecast" }
      ])
      expect(r.receipt?.kind).toBe("answered")
      expect(r.receipt?.summary).toBe("Answered Puck · Home dashboard tiles")
      expect(r.narration.shortSpoken).toBe("Sent your answer to Puck.")
      expect(r.awaitReply).toEqual({ threadId: "thread-puck", runId: "run-p-1" })
    }).pipe(Effect.provide(hostLayer(script, "personal")))
  })

  it.effect("answer aimed at an approval maps an explicit decline onto the approval", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "answer", agentId: "thread-george", message: "decline" })
    return Effect.gen(function*() {
      yield* say("George, decline that")
      expect(script.ops("respondApproval").map((c) => c.args.decision)).toEqual(["decline"])
      expect(script.ops("answerQuestion")).toEqual([])
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("answer aimed at an approval with an unclear answer does nothing and asks", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "answer", agentId: "thread-george", message: "maybe later" })
    return Effect.gen(function*() {
      const r = yield* say("George, maybe later")
      expect(script.ops("respondApproval")).toEqual([])
      expect(r.receipt).toBeNull()
      expect(r.narration.shortSpoken).toBe("George is waiting on an approval. Say approve or decline.")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("interrupt: stops the agent's running turn", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "interrupt", agentId: "thread-michael" })
    return Effect.gen(function*() {
      const r = yield* say("Stop Michael")
      expect(script.agentOps("interruptThread").map((c) => c.args)).toEqual([
        { threadId: "thread-michael", reason: "Voice interrupt: Stop Michael", host: false }
      ])
      expect(r.receipt?.kind).toBe("interrupted")
      expect(r.receipt?.summary).toBe("Interrupted Michael · Billing webhook fix")
      expect(r.narration.shortSpoken).toBe("Stopped Michael.")
      expect(script.agentOps("sendMessage")).toEqual([])
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("interrupt on an agent that is not running says so (and still sends the harmless stop)", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "interrupt", agentId: "thread-emma" })
    return Effect.gen(function*() {
      const r = yield* say("Stop Emma")
      expect(script.agentOps("interruptThread")).toHaveLength(1)
      expect(r.narration.shortSpoken).toBe("Emma wasn't running anything.")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("start: launches a thread in the project the Host named, with its title and the task", () => {
    const script = new Script()
    script.projects = [
      { projectId: "proj-host", name: "SpeakWithAgents Host", path: "/nonexistent/host-workspace" },
      { projectId: "proj-recipes", name: "Recipe app", path: "/w/recipes" },
      { projectId: "proj-blog", name: "Blog", path: "/w/blog" }
    ]
    script.hostReply = () =>
      directive({ action: "start", message: "Add a dark mode toggle to settings", title: "Dark mode toggle", project: "Blog" })
    return Effect.gen(function*() {
      const r = yield* say("Start a new thread on the blog to add a dark mode toggle")
      const launches = script.agentOps("launchThread").filter((c) => c.args.host === false)
      expect(launches.map((c) => c.args)).toEqual([
        { projectId: "proj-blog", title: "Dark mode toggle", message: "Add a dark mode toggle to settings", host: false }
      ])
      expect(r.receipt?.kind).toBe("started")
      expect(r.receipt?.summary).toBe("Started · Dark mode toggle")
      expect(r.receipt?.heardText).toBe("Start a new thread on the blog to add a dark mode toggle")
      expect(r.receipt?.agentId).toMatch(/^thread-/)
      expect(r.awaitReply?.threadId).toBe(r.receipt?.agentId)
      expect(r.awaitReply?.runId).toMatch(/^run-/)
      expect(r.narration.shortSpoken).toBe("Started a new thread on Dark mode toggle.")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("start without a project hint never uses the Host project", () => {
    const script = new Script()
    script.projects = [
      { projectId: "proj-host", name: "SpeakWithAgents Host", path: "/nonexistent/host-workspace" },
      { projectId: "proj-work", name: "Work", path: "/w/work" }
    ]
    script.hostReply = () => directive({ action: "start", message: "Write release notes" })
    return Effect.gen(function*() {
      yield* say("Start a new thread to write release notes")
      const launch = script.agentOps("launchThread").find((c) => c.args.host === false)
      expect(launch?.args.projectId).toBe("proj-work")
      expect(launch?.args.title).toBe("Write release notes")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("start keeps a spoken SWA smoke title verbatim", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "start", message: "Reply with ok", title: "Smoke test" })
    return Effect.gen(function*() {
      yield* say("Start a new thread called SWA smoke start 42, reply with ok")
      const launch = script.agentOps("launchThread").find((c) => c.args.host === false)
      expect(launch?.args.title).toBe("SWA smoke start 42, reply with ok")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("start awaits the launched run itself, so interrupting the new thread later awaits only the new run", () => {
    const script = new Script()
    script.hostReply = (heard) =>
      heard.startsWith("Start")
        ? directive({ action: "start", message: "Write out the numbers 1 to 5000" })
        : directive({ action: "route", agentId: null, message: "Just say done" })
    return Effect.gen(function*() {
      const started = yield* say("Start a new thread SWA smoke busy. Write out the numbers 1 to 5000")
      const id = started.receipt!.agentId!
      const t3 = yield* T3Client
      const launchRun = (yield* t3.getThread(id)).latestRunId
      expect(started.awaitReply).toEqual({ threadId: id, runId: launchRun })
      const router = yield* HostRouter
      const agents = yield* currentAgents
      const r = yield* router.routeUtterance({ heardText: "Just say done", focusAgentId: id, agents })
      expect(r.receipt?.kind).toBe("interrupted")
      expect(r.awaitReply?.runId).toMatch(/^run-/)
      expect(r.awaitReply?.runId).not.toBe(launchRun)
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("an explicit start command is started even when the Host answers host_reply (seen live)", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "host_reply", spoken: "Got it, starting a new SWA smoke start thread." })
    return Effect.gen(function*() {
      const r = yield* say("Start a new thread SWA smoke start. Reply with one short friendly sentence and do nothing else.")
      const launch = script.agentOps("launchThread").find((c) => c.args.host === false)
      expect(launch?.args).toMatchObject({
        title: "SWA smoke start",
        message: "SWA smoke start. Reply with one short friendly sentence and do nothing else."
      })
      expect(r.receipt?.kind).toBe("started")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("a host_reply to an utterance that only mentions a new thread is not overridden", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "host_reply", spoken: "No new threads today." })
    return Effect.gen(function*() {
      const r = yield* say("Did anyone start a new thread today?")
      expect(script.agentOps("launchThread")).toEqual([])
      expect(r.receipt).toBeNull()
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("start with no usable project launches nothing and says why", () => {
    const script = new Script()
    script.projects = [{ projectId: "proj-host", name: "SpeakWithAgents Host", path: "/h" }]
    script.hostReply = () => directive({ action: "start", message: "Do a thing" })
    return Effect.gen(function*() {
      const r = yield* say("Start a new thread to do a thing")
      expect(script.agentOps("launchThread").filter((c) => c.args.host === false)).toEqual([])
      expect(r.receipt).toBeNull()
      expect(r.narration.shortSpoken).toContain("couldn't find a project")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("host_reply: speaks the Host's own answer and acts on nothing", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "host_reply", spoken: "George needs an approval; Michael is still working." })
    return Effect.gen(function*() {
      const r = yield* say("What's everyone doing?")
      expect(r.speaker).toBe("host")
      expect(r.receipt).toBeNull()
      expect(r.narration.shortSpoken).toBe("George needs an approval; Michael is still working.")
      expect(script.agentOps("sendMessage")).toEqual([])
      expect(script.ops("respondApproval")).toEqual([])
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("more after a Host answer expands the Host's answer", () => {
    const script = new Script()
    script.hostReply = (heard) =>
      heard.startsWith("What")
        ? directive({
          action: "host_reply",
          spoken: "George is waiting on you. Michael is fixing webhooks. Emma hit an error on the SSO redirect and stopped."
        })
        : directive({ action: "more" })
    return Effect.gen(function*() {
      const first = yield* say("What's going on?")
      expect(first.narration.canExpandMore).toBe(true)
      expect(first.narration.shortSpoken).not.toContain("Emma")
      const more = yield* say("More")
      expect(more.speaker).toBe("host")
      expect(more.narration.shortSpoken).toContain("Emma hit an error")
      expect(more.narration.canExpandMore).toBe(false)
      // "More" is handled locally: the Host is not asked again.
      expect(script.hostOps("sendMessage")).toHaveLength(1)
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("more for a picked agent expands its last update without code or paths", () => {
    const script = new Script()
    return Effect.gen(function*() {
      const router = yield* HostRouter
      const agents = yield* currentAgents
      const george = agents.find((a) => a.id === "thread-george")!
      const short = yield* router.summarizeAgent(george, "run-g-1")
      expect(short.canExpandMore).toBe(true)
      const more = yield* say("tell me more", "thread-george")
      expect(more.speaker).toBe("agent")
      expect(more.agent?.id).toBe("thread-george")
      expect(more.narration.shortSpoken).toContain("signed payload")
      expect(more.narration.shortSpoken).not.toMatch(/session\.ts|signToken|```/)
      expect(more.narration.attachments.map((a) => a.kind)).toEqual(["diff", "paths"])
      expect(script.calls.filter((c) => c.op === "sendMessage")).toEqual([])
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("the Host's more directive expands the named agent", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "more", agentId: "thread-george" })
    return Effect.gen(function*() {
      const r = yield* say("Tell me more about what George did")
      expect(r.speaker).toBe("agent")
      expect(r.agent?.id).toBe("thread-george")
      expect(r.narration.canExpandMore).toBe(false)
    }).pipe(Effect.provide(hostLayer(script)))
  })
})

describe("voice action failure paths", () => {
  it.effect("a directive naming an agent that does not exist acts on nothing", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "route", agentId: "thread-nobody", message: "hi" })
    return Effect.gen(function*() {
      const r = yield* say("Tell somebody hi")
      expect(script.agentOps("sendMessage")).toEqual([])
      expect(r.receipt).toBeNull()
      expect(r.narration.shortSpoken).toBe("Tell me which agent you want to talk to.")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("approve on an agent with no pending approval makes no T3 call", () => {
    const script = new Script()
    script.hostReply = () => directive({ action: "approve", agentId: "thread-michael" })
    return Effect.gen(function*() {
      const r = yield* say("Approve Michael")
      expect(script.ops("respondApproval")).toEqual([])
      expect(script.ops("answerQuestion")).toEqual([])
      expect(r.receipt).toBeNull()
      expect(r.narration.shortSpoken).toBe("Michael isn't waiting on an approval.")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("a Host reply that is not JSON falls back to direct routing and says so", () => {
    const script = new Script()
    script.hostReply = () => "Sure! I'll get right on that."
    return Effect.gen(function*() {
      const r = yield* say("What is everyone working on?")
      expect(r.narration.shortSpoken).toMatch(/^The Host gave me nothing I could use/)
      expect(r.receipt).toBeNull()
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("a Host reply with an unknown action is ignored, not executed", () => {
    const script = new Script()
    script.hostReply = () => '{"action":"delete_everything","agentId":"thread-george"}'
    return Effect.gen(function*() {
      const r = yield* say("Do something")
      expect(script.ops("respondApproval")).toEqual([])
      expect(r.narration.shortSpoken).toMatch(/^The Host gave me nothing I could use/)
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("a Host timeout stops the stuck Host run and falls back", () => {
    const script = new Script()
    script.hostWait = { status: "running", timedOut: true }
    return Effect.gen(function*() {
      const r = yield* say("What is everyone working on?")
      expect(r.narration.shortSpoken).toMatch(/^The Host was slow/)
      expect(script.hostOps("interruptThread")).toHaveLength(1)
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("a Host run blocked on a tool approval is stopped, not left to block the next utterance", () => {
    const script = new Script()
    script.hostWait = { status: "waiting", timedOut: false }
    return Effect.gen(function*() {
      const r = yield* say("What is everyone working on?")
      expect(script.hostOps("interruptThread")).toHaveLength(1)
      expect(r.narration.shortSpoken).toMatch(/^The Host gave me nothing I could use/)
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("a deleted Host thread is recreated once and the utterance still goes through", () => {
    const script = new Script()
    script.hostSendFailures = ["T3 t3_thread_send failed (thread_not_found): Thread was not found."]
    script.hostReply = () => directive({ action: "host_reply", spoken: "All good." })
    return Effect.gen(function*() {
      const r = yield* say("How are things?")
      expect(r.narration.shortSpoken).toBe("All good.")
      // The send that hit the missing thread is retried once after the Host thread is looked up again.
      expect(script.hostOps("sendMessage")).toHaveLength(2)
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("a T3 error while approving surfaces as a SpeechError from the host stage", () => {
    const script = new Script()
    script.fail.respondApproval = "T3 runtime-request.respond failed (rpc_failure): nope"
    script.hostReply = () => directive({ action: "approve", agentId: "thread-george" })
    return Effect.gen(function*() {
      const exit = yield* Effect.exit(say("Approve George"))
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const err = exit.cause.reasons.find((r) => r._tag === "Fail")
        expect(err && err._tag === "Fail" && err.error).toBeInstanceOf(SpeechError)
        expect(err && err._tag === "Fail" && (err.error as SpeechError).reason).toContain("rpc_failure")
      }
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("two utterances in flight each get their own Host reply", () => {
    const script = new Script()
    script.hostReply = (heard) =>
      heard.includes("Emma")
        ? directive({ action: "route", agentId: "thread-emma", message: "for emma" })
        : directive({ action: "route", agentId: "thread-michael", message: "for michael" })
    return Effect.gen(function*() {
      const [a, b] = yield* Effect.all([say("Tell Emma something"), say("Tell Michael something")], {
        concurrency: "unbounded"
      })
      expect(a.receipt?.agentId).toBe("thread-emma")
      expect(b.receipt?.agentId).toBe("thread-michael")
      const sent = script.agentOps("sendMessage").map((c) => `${c.args.threadId}:${c.args.message}`).sort()
      expect(sent).toEqual(["thread-emma:for emma", "thread-michael:for michael"])
    }).pipe(Effect.provide(hostLayer(script)))
  })
})

describe("focused agent rules", () => {
  it.effect("talking to a busy picked agent interrupts it first (restart), with no Host call", () => {
    const script = new Script()
    return Effect.gen(function*() {
      const r = yield* say("Look at the retry logic instead", "thread-michael")
      expect(script.agentOps("sendMessage").map((c) => c.args)).toEqual([
        { threadId: "thread-michael", message: "Look at the retry logic instead", mode: "restart", host: false }
      ])
      expect(script.hostOps("sendMessage")).toEqual([])
      expect(r.receipt?.kind).toBe("interrupted")
      const t3 = yield* T3Client
      // The Fake behaves like T3: the old turn ends, the new one runs and settles.
      expect((yield* t3.getThread(AgentId.make("thread-michael"))).status).toBe("done")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("'don't stop' to a picked agent is a message, not an interrupt", () => {
    const script = new Script()
    return Effect.gen(function*() {
      const r = yield* say("Don't stop, keep going", "thread-michael")
      expect(script.agentOps("interruptThread")).toEqual([])
      expect(script.agentOps("sendMessage")).toHaveLength(1)
      expect(r.receipt?.kind).toBe("interrupted")
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("a short 'no' to a picked agent's approval declines it", () => {
    const script = new Script()
    return Effect.gen(function*() {
      yield* say("No.", "thread-george")
      expect(script.ops("respondApproval").map((c) => c.args.decision)).toEqual(["decline"])
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("an ambiguous yes-and-no to a picked agent's approval is passed on, not decided", () => {
    const script = new Script()
    return Effect.gen(function*() {
      yield* say("Yes but no", "thread-george")
      expect(script.ops("respondApproval")).toEqual([])
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("speaking to a picked agent with a question answers it", () => {
    const script = new Script()
    return Effect.gen(function*() {
      const r = yield* say("Compact", "thread-puck")
      expect(script.ops("answerQuestion").map((c) => c.args)).toEqual([
        { threadId: "thread-puck", requestId: "req-puck-1", answer: "Compact" }
      ])
      expect(r.receipt?.kind).toBe("answered")
    }).pipe(Effect.provide(hostLayer(script, "personal")))
  })

  it.effect("a picked agent that no longer exists gets a spoken notice and no call", () => {
    const script = new Script()
    return Effect.gen(function*() {
      const r = yield* say("Hello", "thread-gone")
      expect(r.narration.shortSpoken).toBe("I can't find that agent any more. Pick another one.")
      expect(script.calls.filter((c) => c.op !== "listProjects")).toEqual([])
    }).pipe(Effect.provide(hostLayer(script)))
  })
})

describe("fallback routing safety (Host slow or down)", () => {
  it.effect("a casual 'yes' or 'don't know' never approves or declines anything", () => {
    const script = new Script()
    script.hostWait = { status: "running", timedOut: true }
    return Effect.gen(function*() {
      yield* say("Yes, what's up?")
      yield* say("I don't know what George is doing")
      expect(script.ops("respondApproval")).toEqual([])
    }).pipe(Effect.provide(hostLayer(script)))
  })

  it.effect("an explicit 'approve George' still works when the Host is down", () => {
    const script = new Script()
    script.hostSendFailures = ["T3 transport: connection refused", "T3 transport: connection refused"]
    return Effect.gen(function*() {
      const r = yield* say("Approve George")
      expect(script.ops("respondApproval").map((c) => c.args.decision)).toEqual(["accept"])
      expect(r.narration.shortSpoken).toMatch(/^The Host isn't reachable/)
    }).pipe(Effect.provide(hostLayer(script)))
  })
})
