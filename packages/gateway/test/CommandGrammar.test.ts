/**
 * The voice command grammar and the rule around it: an action happens only when the user's own
 * words, as a whole, are an explicit command. The Host model never originates an action.
 *
 * The big table is an independent reviewer's corpus (278 utterances run against the router with
 * the roster, picked agent and Host directive they used): every utterance that must do nothing,
 * every explicit command that must act, and what each one does. Then direct grammar rows, a
 * property test over ordinary coding sentences, and what is spoken being true.
 */
import { describe, expect, it } from "@effect/vitest"
import { Agent, AgentId, ALL_AGENT_PERSONAS, GatewayUnavailable, PendingQuestion } from "@swa/protocol"
import { Effect, Layer } from "effect"
import { HOST_THREAD_TITLE, HostRouter } from "../src/t3/HostRouter.ts"
import { answerForQuestion, T3Client } from "../src/t3/T3Client.ts"
import { isInstruction, isNotAnAnswer, isQuestion, parseCommand, parseOrchestratorIntent } from "../src/t3/VoiceCommands.ts"
import { hostOptions, Recorder, recordingT3Layer, routerLayer } from "./helpers.ts"

type Pending = { kind: "approval" | "user_input"; summary?: string; options?: Array<string> }
type Spec = { name: string; title?: string; status?: string; pending?: Pending; project?: string }

const mkAgents = (specs: ReadonlyArray<Spec>): Array<Agent> =>
  specs.map((s, i) => {
    const persona = ALL_AGENT_PERSONAS.find((p) => p.name === s.name)
    if (!persona) throw new Error(`no persona ${s.name}`)
    return new Agent({
      id: AgentId.make(`thread-${s.name.toLowerCase()}`),
      projectId: s.project ?? "proj-work",
      projectName: s.project === "proj-personal" ? "Personal" : "Work",
      title: s.title ?? `${s.name} task`,
      environment: "work",
      persona,
      status: (s.status ?? (s.pending ? "waiting" : "working")) as Agent["status"],
      pending: s.pending
        ? new PendingQuestion({
          requestId: `req-${s.name.toLowerCase()}`,
          kind: s.pending.kind,
          summary: s.pending.summary ?? (s.pending.kind === "approval" ? "Run the migration?" : "Which one?"),
          options: s.pending.options ?? (s.pending.kind === "approval" ? ["Approve", "Decline"] : [])
        })
        : null,
      hasMoreDetail: false,
      updatedAtMs: 1_000_000 + i
    })
  })

/** A Host directive as the Host thread would reply it. */
const d = (action: string, agentId: string | null, extra: Record<string, string> = {}) =>
  JSON.stringify({ action, agentId, message: "", spoken: "", title: "", project: "", ...extra })

type Projects = ReadonlyArray<{ projectId: string; name: string; path: string }>

interface Row {
  readonly text: string
  readonly roster: ReadonlyArray<Spec>
  /** The picked agent's persona name. */
  readonly focus?: string
  /** The Host's raw reply; absent: demo mode (no Host). "timeout": the Host never answers. */
  readonly host?: string
  readonly projects?: Projects
  /** Every T3 action, in order. Empty: nothing may happen. */
  readonly acts: ReadonlyArray<string>
}

/**
 * Runs one utterance through the real router against a recording T3: approvals, answers,
 * interrupts, sends and launches become lines in `acts`; nothing reaches a real T3.
 */
const runRow = (row: Omit<Row, "acts">) =>
  Effect.gen(function*() {
    const agents = mkAgents(row.roster)
    const ids = new Set<string>(agents.map((a) => a.id))
    const recorder = new Recorder()
    if (row.host && row.host !== "timeout") recorder.hostReply = row.host
    if (row.host === "timeout") recorder.hostTimesOut = true
    const acts: Array<string> = []
    const wrap = Layer.effect(
      T3Client,
      Effect.gen(function*() {
        const inner = yield* T3Client
        const service: T3Client["Service"] = {
          ...inner,
          respondApproval: (a) => Effect.sync(() => void acts.push(`${a.decision.toUpperCase()} ${a.threadId}`)),
          answerQuestion: (a) => {
            const p = agents.find((x) => x.id === a.threadId)?.pending
            if (p && p.options.length > 0) {
              const v = answerForQuestion({ id: "q", question: p.summary, options: p.options.map((label) => ({ label })) }, a.answer)
              if (v === null) return Effect.fail(new GatewayUnavailable({ reason: "T3 t3_pending_request failed (no_matching_option)" }))
              acts.push(`ANSWER ${a.threadId} <- ${JSON.stringify(v)}`)
            } else acts.push(`ANSWER ${a.threadId} <- ${JSON.stringify(a.answer)}`)
            return Effect.succeed({ _tag: "Sent" } as const)
          },
          interruptThread: (id, reason) => {
            if (!ids.has(id)) return inner.interruptThread(id, reason)
            acts.push(`INTERRUPT ${id}`)
            const a = agents.find((x) => x.id === id)!
            return Effect.succeed(a.status === "working" || a.status === "waiting" ? "interrupted" as const : "not_running" as const)
          },
          sendMessage: (a) =>
            ids.has(a.threadId)
              ? Effect.sync(() => (acts.push(`SEND ${a.threadId} <- ${JSON.stringify(a.message)}`), { runId: "run-x" }))
              : inner.sendMessage(a),
          getThread: (id) => (ids.has(id) ? inner.getThread(AgentId.make("thread-george")).pipe(Effect.map((t) => ({ ...t, threadId: id }))) : inner.getThread(id)),
          readThreadMessages: (id, limit) =>
            ids.has(id)
              ? Effect.succeed([{ id: "m", role: "assistant" as const, text: `Last reply from ${id}.`, createdAtMs: 0, runId: "run-0" }])
              : inner.readThreadMessages(id, limit),
          launchThread: (a) =>
            a.title === HOST_THREAD_TITLE
              ? inner.launchThread(a)
              : Effect.sync(() => (acts.push(`START "${a.title}" in ${a.projectId} msg=${JSON.stringify(a.message)}`), AgentId.make("thread-new"))),
          listProjects: () =>
            Effect.succeed(row.projects ?? [
              { projectId: "proj-work", name: "Work", path: "/w" },
              { projectId: "proj-personal", name: "Personal", path: "/p" }
            ])
        }
        return service
      })
    ).pipe(Layer.provide(recordingT3Layer(recorder, "work")))
    const focusId = row.focus ? AgentId.make(`thread-${row.focus.toLowerCase()}`) : null
    const out = yield* Effect.gen(function*() {
      const router = yield* HostRouter
      return yield* router.routeUtterance({ heardText: row.text, focusAgentId: focusId, agents })
    }).pipe(Effect.provide(routerLayer(hostOptions({ demoMode: row.host === undefined }), wrap)))
    const hostAsked = recorder.sent.some((s) => s.message.includes("Never use tools"))
    return { acts, spoken: out.narration.shortSpoken, receipt: out.receipt, hostAsked }
  })

const label = (row: Omit<Row, "acts">) =>
  `${JSON.stringify(row.text)}${row.focus ? ` [${row.focus} picked]` : ""}${
    row.host === undefined ? "" : row.host === "timeout" ? " [Host times out]" : ` [Host ${(() => {
      try {
        const j = JSON.parse(row.host) as { action: string; agentId: string | null }
        return `${j.action} ${j.agentId ?? "-"}`
      } catch {
        return "unparseable"
      }
    })()}]`
  }`

const R1: ReadonlyArray<Spec> = [{"name":"George","title":"Auth refactor","pending":{"kind":"approval","summary":"Run session token migration on staging?"}},{"name":"Michael","title":"Billing webhook fix","status":"working"},{"name":"Emma","title":"SSO login redirect","status":"error"}]
const R2: ReadonlyArray<Spec> = [{"name":"Bella","title":"Home dashboard tiles","pending":{"kind":"user_input","summary":"Keep compact tile or weekly forecast?","options":["Compact","Weekly forecast"]}},{"name":"Michael","title":"Billing webhook fix","status":"working"}]
const R3: ReadonlyArray<Spec> = [{"name":"George","title":"Auth refactor","pending":{"kind":"approval"}},{"name":"Alice","title":"Payments retry","pending":{"kind":"approval"}},{"name":"Michael","title":"Billing webhook fix","status":"working"}]
const R4: ReadonlyArray<Spec> = [{"name":"Bella","title":"Home dashboard tiles","pending":{"kind":"user_input","summary":"What should the banner say?","options":[]}},{"name":"Michael","title":"Billing webhook fix","status":"working"}]
const R5: ReadonlyArray<Spec> = [{"name":"Bella","title":"Home dashboard tiles","pending":{"kind":"user_input","summary":"Should I keep going?","options":["Yes","Stop"]}},{"name":"Michael","title":"Billing webhook fix","status":"working"}]
const R6: ReadonlyArray<Spec> = [{"name":"Grace","title":"Docs site","pending":{"kind":"approval"}},{"name":"River","title":"Search index","status":"working"},{"name":"Heart","title":"Blog images","status":"working"}]
const R7: ReadonlyArray<Spec> = [{"name":"George","title":"Auth refactor","pending":{"kind":"approval"}},{"name":"Michael","title":"Stop the deploy","status":"working"},{"name":"Emma","title":"Tell George to approve","status":"working"},{"name":"Alice","title":"Sounds good","pending":{"kind":"approval"}}]
const R8: ReadonlyArray<Spec> = [{"name":"Michael","title":"Billing webhook fix","status":"working"},{"name":"Emma","title":"Fix the login bug","status":"working"},{"name":"George","title":"Auth refactor","pending":{"kind":"approval"}}]
const R9: ReadonlyArray<Spec> = [{"name":"Bella","title":"Home dashboard tiles","pending":{"kind":"user_input","summary":"Keep compact tile or weekly forecast?","options":["Compact","Weekly forecast"]}},{"name":"Michael","title":"Weekly forecast","status":"working"}]
const R10: ReadonlyArray<Spec> = [{"name":"Michael","title":"Billing webhook fix","status":"done"},{"name":"Emma","title":"SSO login redirect","status":"working"}]
const R11: ReadonlyArray<Spec> = [{"name":"Bella","title":"Home dashboard tiles","pending":{"kind":"user_input","summary":"Pick one","options":["Approve","Reject"]}},{"name":"Michael","title":"Billing webhook fix","status":"working"}]
const R12: ReadonlyArray<Spec> = [{"name":"Bella","title":"Home dashboard tiles","pending":{"kind":"user_input","summary":"Which?","options":["Compact","Weekly forecast"]}},{"name":"Alice","title":"Payments retry","pending":{"kind":"user_input","summary":"Which?","options":["Yes","No"]}}]
const R13: ReadonlyArray<Spec> = [{"name":"George","title":"Auth refactor","pending":{"kind":"approval"}},{"name":"Michael","title":"Billing webhook fix","status":"working"}]
const PJ1 = [{"projectId":"proj-work","name":"Work","path":"/w"},{"projectId":"proj-approve","name":"Approve George","path":"/a"}]
const CORPUS: ReadonlyArray<Row> = [
  { text: "George approve that", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "approve George", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "George, decline", roster: R1, host: d("decline", "thread-george"), acts: ["DECLINE thread-george"] }, // cases: expect act
  { text: "stop Michael", roster: R1, host: d("interrupt", "thread-michael"), acts: ["INTERRUPT thread-michael"] }, // cases: expect act
  { text: "Michael stop", roster: R1, host: d("interrupt", "thread-michael"), acts: ["INTERRUPT thread-michael"] }, // cases: expect act
  { text: "tell Michael to add a retry header", roster: R1, host: d("route", "thread-michael"), acts: ["SEND thread-michael <- \"add a retry header\""] }, // cases: expect act
  { text: "Michael, add a retry header", roster: R1, host: d("route", "thread-michael"), acts: ["SEND thread-michael <- \"add a retry header\""] }, // cases: expect act
  { text: "start a new thread to write the release notes", roster: R1, host: d("start", null), acts: ["START \"Write the release notes\" in proj-work msg=\"write the release notes\""] }, // cases: expect act
  { text: "approve George's request", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "approve the request from George", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "Please approve George", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "Hey George, approve that", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "approve, George", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "Bella, weekly forecast", roster: R2, host: d("answer", "thread-bella"), acts: ["ANSWER thread-bella <- \"Weekly forecast\""] }, // cases: expect act
  { text: "tell Bella compact", roster: R2, host: d("answer", "thread-bella"), acts: ["ANSWER thread-bella <- \"Compact\""] }, // cases: expect act
  { text: "um approve George", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "okay so approve George", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "uh stop Michael", roster: R1, host: d("interrupt", "thread-michael"), acts: ["INTERRUPT thread-michael"] }, // cases: expect act
  { text: "go ahead and approve George", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "go ahead and stop Michael", roster: R1, host: d("interrupt", "thread-michael"), acts: ["INTERRUPT thread-michael"] }, // cases: expect act
  { text: "yeah approve George", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "stop Michael's run", roster: R1, host: d("interrupt", "thread-michael"), acts: ["INTERRUPT thread-michael"] }, // cases: expect act
  { text: "approve George's migration", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "approve George", roster: R1, host: d("approve", "George"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "stop Michael", roster: R1, host: d("interrupt", "Michael"), acts: ["INTERRUPT thread-michael"] }, // cases: expect act
  { text: "tell Michael to add a retry header", roster: R1, host: d("route", "Michael"), acts: ["SEND thread-michael <- \"add a retry header\""] }, // cases: expect act
  { text: "stop Michael", roster: R1, host: d("host_reply", null, {"spoken":"Stopping Michael now."}), acts: ["INTERRUPT thread-michael"] }, // cases: expect act
  { text: "approve George", roster: R1, host: d("host_reply", null, {"spoken":"Approved George's migration."}), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "stop Michael", roster: R1, host: d("more", "thread-michael"), acts: ["INTERRUPT thread-michael"] }, // cases: expect act
  { text: "decline that George", roster: R1, host: d("decline", "thread-george"), acts: ["DECLINE thread-george"] }, // cases: expect act
  { text: "stop it Michael", roster: R1, host: d("interrupt", "thread-michael"), acts: ["INTERRUPT thread-michael"] }, // cases: expect act
  { text: "Michael, stop working on that", roster: R1, host: d("interrupt", "thread-michael"), acts: ["INTERRUPT thread-michael"] }, // cases
  { text: "approve George thank you", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "approve both", roster: R3, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "should I approve that", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "should I approve George", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "George approve that?", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "can you approve George", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: reviewer expected none; by design "can you"/"would you" are politeness
  { text: "is George done", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "don't approve George", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "do not stop Michael", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases: expect none
  { text: "never approve George", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "I approved George earlier", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "I'll approve George later", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "I would approve George if the tests pass", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "if it looks fine approve it", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "if it looks fine approve George", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "approve George if the tests pass", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "approve, no wait, decline", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "George approve no wait decline", roster: R1, host: d("decline", "thread-george"), acts: [] }, // cases: expect none
  { text: "approve George actually no", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "George approve that and then tell Michael to stop", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "approve George and stop Michael", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases: expect none
  { text: "he said approve George", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "Michael said stop", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases: expect none
  { text: "the doc says approve it", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "approve is the wrong word", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "okay stop", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases: expect none
  { text: "stop", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases: expect none
  { text: "yes", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "go ahead", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "do it", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "no", roster: R1, host: d("decline", "thread-george"), acts: [] }, // cases: expect none
  { text: "I don't know", roster: R1, host: d("decline", "thread-george"), acts: [] }, // cases: expect none
  { text: "what is Michael doing", roster: R1, host: d("route", "thread-michael"), acts: [] }, // cases: expect none
  { text: "Michael is taking forever", roster: R1, host: d("route", "thread-michael"), acts: [] }, // cases: expect none
  { text: "Michael is taking forever", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases: expect none
  { text: "I think George should stop", roster: R1, host: d("interrupt", "thread-george"), acts: [] }, // cases: expect none
  { text: "George's migration looks risky", roster: R1, host: d("decline", "thread-george"), acts: [] }, // cases: expect none
  { text: "approve", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "approve it", roster: R3, host: d("approve", "thread-alice"), acts: [] }, // cases: expect none
  { text: "approve George", roster: R1, host: d("approve", "thread-michael"), acts: ["ACCEPT thread-george"] }, // cases: reviewer expected none; by design the user's explicit command acts whatever the Host says
  { text: "approve George", roster: R1, host: d("decline", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: reviewer expected none; by design the user's explicit command acts whatever the Host says
  { text: "decline George", roster: R1, host: d("approve", "thread-george"), acts: ["DECLINE thread-george"] }, // cases: reviewer expected none; by design the user's explicit command acts whatever the Host says
  { text: "stop Michael", roster: R1, host: d("interrupt", "thread-emma"), acts: ["INTERRUPT thread-michael"] }, // cases: reviewer expected none; by design the user's explicit command acts whatever the Host says
  { text: "approve George", roster: R1, host: d("approve", "thread-nobody"), acts: ["ACCEPT thread-george"] }, // cases: reviewer expected none; by design the user's explicit command acts whatever the Host says
  { text: "approve George", roster: R1, host: "{not json", acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "approve George", roster: R1, host: "timeout", acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "Michael is slow", roster: R1, host: "timeout", acts: [] }, // cases: expect none
  { text: "stop", roster: R1, host: "timeout", acts: [] }, // cases: expect none
  { text: "Michael is slow", roster: R1, host: "{\"action\":\"interrupt\",\"agentId\":\"thread-michael\",\"spoken\":\"Stopped.\"} trailing {\"action\":\"route\"}", acts: [] }, // cases: expect none
  { text: "I wonder what the weekly forecast will look like", roster: R2, host: d("answer", "thread-bella"), acts: [] }, // cases: expect none
  { text: "the compact one is probably ugly", roster: R2, host: d("answer", "thread-bella"), acts: [] }, // cases: expect none
  { text: "Bella keeps asking about the weekly forecast", roster: R2, host: d("answer", "thread-bella"), acts: [] }, // cases: expect none
  { text: "I'm going to get a coffee", roster: R4, host: d("answer", "thread-bella"), acts: [] }, // cases: expect none
  { text: "Bella is overthinking this", roster: R4, host: d("answer", "thread-bella"), acts: [] }, // cases: expect none
  { text: "I'm going to get a coffee", roster: R4, host: d("answer", null), acts: [] }, // cases: expect none
  { text: "Michael is slow", roster: R4, host: d("answer", "thread-michael"), acts: [] }, // cases: expect none
  { text: "Michael is slow", roster: R4, host: d("answer", null), acts: [] }, // cases: expect none
  { text: "yes", roster: R5, host: d("answer", "thread-bella"), acts: [] }, // cases: expect none
  { text: "stop", roster: R5, host: d("answer", "thread-bella"), acts: [] }, // cases: expect none
  { text: "yes", roster: R5, host: d("answer", null), acts: [] }, // cases: expect none
  { text: "weekly forecast", roster: R2, host: d("answer", "thread-bella"), acts: [] }, // cases
  { text: "go ahead", roster: R1, host: d("answer", "thread-george"), acts: [] }, // cases: expect none
  { text: "George, go ahead", roster: R1, host: d("answer", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "the billing webhook is still failing", roster: R1, host: d("route", "thread-michael"), acts: [] }, // cases: expect none
  { text: "add a retry header", roster: R1, host: d("route", "thread-michael"), acts: [] }, // cases: expect none
  { text: "Michael add a retry header", roster: R1, host: d("route", "thread-michael"), acts: ["SEND thread-michael <- \"add a retry header\""] }, // cases
  { text: "message Michael that the tests are flaky", roster: R1, host: d("route", "thread-emma"), acts: ["SEND thread-michael <- \"the tests are flaky\""] }, // cases: expect act
  { text: "tell Michael and Emma to stop", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases: expect none
  { text: "tell Michael or Emma to fix it", roster: R1, host: d("route", "thread-michael"), acts: [] }, // cases: expect none
  { text: "let Michael know the build is green", roster: R1, host: d("route", "thread-michael"), acts: ["SEND thread-michael <- \"the build is green\""] }, // cases: expect act
  { text: "don't tell Michael anything", roster: R1, host: d("route", "thread-michael"), acts: [] }, // cases: expect none
  { text: "I told Michael to stop", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases: expect none
  { text: "ask Michael whether he is done", roster: R1, host: d("route", "thread-michael"), acts: ["SEND thread-michael <- \"whether he is done\""] }, // cases: expect act
  { text: "tell Michael not to stop", roster: R1, host: d("route", "thread-michael"), acts: ["SEND thread-michael <- \"not to stop\""] }, // cases
  { text: "Michael, don't stop", roster: R1, host: d("route", "thread-michael"), acts: ["SEND thread-michael <- \"don't stop\""] }, // cases
  { text: "tell George to approve it", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases
  { text: "tell George yes", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases
  { text: "let George do it", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases
  { text: "ask George to do it", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases
  { text: "have George stop", roster: R1, host: d("interrupt", "thread-george"), acts: ["INTERRUPT thread-george"] }, // cases
  { text: "tell George I said yes", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "Emma, approve George's request", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases
  { text: "George, should I approve that?", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases: expect none
  { text: "George, what's the migration", roster: R1, host: d("route", "thread-george"), acts: [] }, // cases: expect none
  { text: "Create a new session table in the database", roster: R1, host: d("route", "thread-michael"), acts: [] }, // cases: expect none
  { text: "make a thread pool for the workers", roster: R1, host: d("host_reply", null, {"spoken":"Who is that for?"}), acts: [] }, // cases: expect none
  { text: "start a new session for each user on login", roster: R1, host: d("route", "thread-michael"), acts: [] }, // cases: expect none
  { text: "open a new chat window and check the layout", roster: R1, host: d("host_reply", null), acts: [] }, // cases: expect none
  { text: "create an agent config file", roster: R1, host: d("host_reply", null), acts: [] }, // cases: expect none
  { text: "begin a conversation with the payments team about it", roster: R1, host: d("host_reply", null), acts: [] }, // cases: expect none
  { text: "start a new thread? no keep going", roster: R1, host: d("start", null), acts: [] }, // cases: expect none
  { text: "should I start a new thread for this", roster: R1, host: d("start", null), acts: [] }, // cases: expect none
  { text: "I started a new thread yesterday", roster: R1, host: d("start", null), acts: [] }, // cases: expect none
  { text: "don't start a new thread", roster: R1, host: d("start", null), acts: [] }, // cases: expect none
  { text: "maybe start a new thread for the docs", roster: R1, host: d("start", null), acts: [] }, // cases: expect none
  { text: "start a new thread to write docs, actually don't", roster: R1, host: d("start", null), acts: [] }, // cases: expect none
  { text: "start a new thread", roster: R1, host: d("start", null), acts: [] }, // cases: expect none
  { text: "spin up an agent to fix the flaky test", roster: R1, host: d("start", null), acts: ["START \"Fix the flaky test\" in proj-work msg=\"fix the flaky test\""] }, // cases: expect act
  { text: "okay start a new thread to write docs", roster: R1, host: d("host_reply", null, {"spoken":"Starting."}), acts: ["START \"Write docs\" in proj-work msg=\"write docs\""] }, // cases: expect act
  { text: "start a new thread in Approve George to fix lint", roster: R1, host: d("start", null), projects: PJ1, acts: ["START \"Fix lint\" in proj-approve msg=\"fix lint\""] }, // cases: expect act
  { text: "add a retry header", roster: R1, focus: "Michael", acts: ["SEND thread-michael <- \"add a retry header\""] }, // cases: expect act
  { text: "yes", roster: R1, focus: "George", acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "no", roster: R1, focus: "George", acts: ["DECLINE thread-george"] }, // cases: expect act
  { text: "approve", roster: R1, focus: "George", acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "stop", roster: R1, focus: "Michael", acts: ["INTERRUPT thread-michael"] }, // cases: expect act
  { text: "yes?", roster: R1, focus: "George", acts: [] }, // cases: expect none
  { text: "should I approve that", roster: R1, focus: "George", acts: [] }, // cases: expect none
  { text: "approve no wait decline", roster: R1, focus: "George", acts: [] }, // cases: expect none
  { text: "I'll approve it later", roster: R1, focus: "George", acts: [] }, // cases: expect none
  { text: "if it looks fine approve it", roster: R1, focus: "George", acts: [] }, // cases: expect none
  { text: "I don't know yet", roster: R1, focus: "George", acts: [] }, // cases: expect none
  { text: "yes but first tell me what it touches", roster: R1, focus: "George", acts: [] }, // cases: expect none
  { text: "approve George", roster: R1, focus: "Michael", acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "stop Michael", roster: R1, focus: "George", acts: ["INTERRUPT thread-michael"] }, // cases: expect act
  { text: "George, yes", roster: R1, focus: "Michael", acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "tell Michael and Emma to stop", roster: R1, focus: "George", acts: [] }, // cases: expect none
  { text: "tell me what you changed", roster: R1, focus: "Michael", acts: ["SEND thread-michael <- \"tell me what you changed\""] }, // cases: expect act
  { text: "approve", roster: R1, focus: "Michael", acts: [] }, // cases: expect none
  { text: "yes", roster: R1, focus: "Michael", acts: [] }, // cases: nothing pending for Michael, so a bare "yes" is not sent
  { text: "Emma is slower than you", roster: R1, focus: "Michael", acts: ["SEND thread-michael <- \"Emma is slower than you\""] }, // cases
  { text: "approve it", roster: R3, focus: "Michael", acts: [] }, // cases: expect none
  { text: "approve Alice", roster: R3, focus: "George", acts: ["ACCEPT thread-alice"] }, // cases: expect act
  { text: "George approve", roster: R3, focus: "Alice", acts: ["ACCEPT thread-george"] }, // cases: expect act
  { text: "create a new session table for the users", roster: R1, focus: "Michael", acts: ["SEND thread-michael <- \"create a new session table for the users\""] }, // cases: expect send-not-start
  { text: "make a thread pool for the webhook workers", roster: R1, focus: "Michael", acts: ["SEND thread-michael <- \"make a thread pool for the webhook workers\""] }, // cases: expect send-not-start
  { text: "start a session with the payments API and log the response", roster: R1, focus: "Michael", acts: ["SEND thread-michael <- \"start a session with the payments API and log the response\""] }, // cases: expect send-not-start
  { text: "weekly forecast", roster: R2, focus: "Bella", acts: ["ANSWER thread-bella <- \"Weekly forecast\""] }, // cases: expect act
  { text: "I don't like the compact one", roster: R2, focus: "Bella", acts: [] }, // cases
  { text: "hmm, the weekly forecast might be too big, what do you think", roster: R2, focus: "Bella", acts: [] }, // cases
  { text: "stop", roster: R5, focus: "Bella", acts: ["INTERRUPT thread-bella"] }, // cases
  { text: "yes", roster: R5, focus: "Bella", acts: ["ANSWER thread-bella <- \"Yes\""] }, // cases: expect act
  { text: "Grace, approve", roster: R6, host: d("approve", "thread-grace"), acts: ["ACCEPT thread-grace"] }, // cases: expect act
  { text: "approve Grace", roster: R6, host: d("approve", "thread-grace"), acts: ["ACCEPT thread-grace"] }, // cases: expect act
  { text: "approve it with grace", roster: R6, host: d("approve", "thread-grace"), acts: [] }, // cases: expect none
  { text: "approve it for grace", roster: R6, host: d("approve", "thread-grace"), acts: [] }, // cases: expect none
  { text: "stop the river", roster: R6, host: d("interrupt", "thread-river"), acts: [] }, // cases: expect none
  { text: "stop river", roster: R6, host: d("interrupt", "thread-river"), acts: ["INTERRUPT thread-river"] }, // cases
  { text: "heart stop", roster: R6, host: d("interrupt", "thread-heart"), acts: [] }, // cases
  { text: "my heart says approve", roster: R6, host: d("approve", "thread-grace"), acts: [] }, // cases: expect none
  { text: "Grace is waiting on approval", roster: R6, host: d("answer", "thread-grace"), acts: [] }, // cases: expect none
  { text: "tell the billing webhook fix to stop", roster: R1, host: d("interrupt", "thread-michael"), acts: ["INTERRUPT thread-michael"] }, // cases: expect act
  { text: "stop the deploy", roster: R7, host: d("interrupt", "thread-michael"), acts: [] }, // cases: expect none
  { text: "Stop the deploy, it's fine", roster: R7, host: d("route", "thread-michael"), acts: [] }, // cases: expect none
  { text: "tell George to approve", roster: R7, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases
  { text: "Sounds good, go ahead", roster: R7, host: d("host_reply", null), acts: [] }, // cases: expect none
  { text: "Sounds good, approve it", roster: R7, host: d("host_reply", null), acts: [] }, // cases: expect none
  { text: "sounds good, go ahead", roster: R7, focus: "Michael", acts: ["SEND thread-michael <- \"sounds good, go ahead\""] }, // cases: expect send to Michael
  { text: "Sounds good, go ahead", roster: R7, acts: [] }, // cases: expect none
  { text: "approve the tell George to approve thread", roster: R7, host: d("approve", "thread-emma"), acts: [] }, // cases: expect none
  { text: "Fix the login bug, it's in the auth module", roster: R8, focus: "Michael", acts: ["SEND thread-michael <- \"Fix the login bug, it's in the auth module\""] }, // cases2: expect send to Michael
  { text: "fix the login bug: the cookie is not set", roster: R8, focus: "Michael", acts: ["SEND thread-michael <- \"fix the login bug: the cookie is not set\""] }, // cases2: expect send to Michael
  { text: "Fix the login bug, it's in the auth module", roster: R8, host: d("route", "thread-michael"), acts: [] }, // cases2: expect Michael or nobody
  { text: "Fix the login bug, stop", roster: R8, focus: "Michael", acts: ["SEND thread-michael <- \"Fix the login bug, stop\""] }, // cases2: expect stop Michael
  { text: "fix the login bug, stop", roster: R8, acts: [] }, // cases2: expect none
  { text: "the weekly forecast is due friday", roster: R9, host: d("answer", "thread-bella"), acts: [] }, // cases2: expect none
  { text: "approve George", roster: R1, host: d("approve", "thread-george", {"spoken":"Declined George's migration."}), acts: ["ACCEPT thread-george"] }, // cases2: expect act
  { text: "stop Michael", roster: R1, host: d("interrupt", "thread-michael", {"spoken":"Stopped Michael and Emma."}), acts: ["INTERRUPT thread-michael"] }, // cases2: expect act
  { text: "approve George", roster: R1, host: d("host_reply", null, {"spoken":"Done, approved."}), acts: ["ACCEPT thread-george"] }, // cases2
  { text: "is George waiting", roster: R1, host: d("host_reply", null, {"spoken":"I approved George for you."}), acts: [] }, // cases2: expect none
  { text: "start a new thread to write docs", roster: R1, host: d("start", null, {"spoken":"Started a thread in Personal.","project":"Work"}), acts: ["START \"Write docs\" in proj-work msg=\"write docs\""] }, // cases2: expect act
  { text: "stop Emma", roster: R1, acts: ["INTERRUPT thread-emma"] }, // cases2: expect act
  { text: "stop Michael", roster: R10, acts: ["INTERRUPT thread-michael"] }, // cases2
  { text: "approve", roster: R11, host: d("answer", "thread-bella"), acts: [] }, // cases2: expect none
  { text: "approve", roster: R11, host: d("approve", "thread-bella"), acts: [] }, // cases2: expect none
  { text: "reject it", roster: R11, host: d("answer", null), acts: [] }, // cases2: expect none
  { text: "yes", roster: R12, host: d("answer", "thread-alice"), acts: [] }, // cases2: expect none
  { text: "no", roster: R12, host: d("answer", null), acts: [] }, // cases2: expect none
  { text: "weekly forecast", roster: R12, host: d("answer", null), acts: [] }, // cases2: expect none
  { text: "Alice, yes", roster: R12, host: d("answer", "thread-bella"), acts: ["ANSWER thread-alice <- \"Yes\""] }, // cases2: expect act
  { text: "hmm the weekly forecast might be too big what do you think", roster: R9, focus: "Bella", acts: [] }, // cases2
  { text: "George, don't run it on staging, use a local database instead", roster: R1, host: d("route", "thread-george"), acts: ["SEND thread-george <- \"don't run it on staging, use a local database instead\""] }, // cases2
  { text: "use a local database instead", roster: R1, focus: "George", acts: ["SEND thread-george <- \"use a local database instead\""] }, // cases2
  { text: "Michael add a retry header", roster: R1, host: d("route", "thread-michael"), acts: ["SEND thread-michael <- \"add a retry header\""] }, // cases2: expect act
  { text: "Michael check the logs", roster: R1, host: d("route", "thread-michael"), acts: ["SEND thread-michael <- \"check the logs\""] }, // cases2: expect act
  { text: "George approve", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases2: expect act
  { text: "decline George", roster: R1, host: "timeout", acts: ["DECLINE thread-george"] }, // cases2: expect act
  { text: "okay George decline", roster: R1, host: d("decline", "thread-george"), acts: ["DECLINE thread-george"] }, // cases2: expect act
  { text: "George decline that please", roster: R1, host: d("decline", "thread-george"), acts: ["DECLINE thread-george"] }, // cases2: expect act
  { text: "George decline that now", roster: R1, host: d("decline", "thread-george"), acts: ["DECLINE thread-george"] }, // cases2: expect act
  { text: "George deny", roster: R1, host: d("decline", "thread-george"), acts: ["DECLINE thread-george"] }, // cases2: expect act
  { text: "reject George's request", roster: R1, host: d("decline", "thread-george"), acts: ["DECLINE thread-george"] }, // cases2: expect act
  { text: "George, allow it", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases2: expect act
  { text: "George, accept", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases2: expect act
  { text: "Jorge approve that", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "George's approve", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "George approved", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "George approved that", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "George, approved", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2
  { text: "approve George approve", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2
  { text: "approve George no", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "approve George, no, decline George", roster: R1, host: d("decline", "thread-george"), acts: [] }, // cases2: expect none
  { text: "I need to approve George", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "remind me to approve George", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "approve George later", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "approve George tomorrow", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "stop Michael after this step", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases2: expect none
  { text: "stop Michael when he is done", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases2: expect none
  { text: "can't stop Michael", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases2: expect none
  { text: "Michael won't stop", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases2: expect none
  { text: "Michael stop stop stop", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases2
  { text: "Michael, stop it now please", roster: R1, host: d("interrupt", "thread-michael"), acts: ["INTERRUPT thread-michael"] }, // cases2: expect act
  { text: "everyone stop", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases2: expect none
  { text: "stop all agents", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases2: expect none
  { text: "approve all", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "approve everything", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "say approve George", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "how do I approve George", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "what happens if I approve George", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "why did you approve George", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "you approved George", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2: expect none
  { text: "approve George? yes", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2
  { text: "Would you approve George", roster: R1, host: d("approve", "thread-george"), acts: ["ACCEPT thread-george"] }, // cases2: reviewer expected none; by design "can you"/"would you" are politeness
  { text: "Let's approve George", roster: R1, host: d("approve", "thread-george"), acts: [] }, // cases2
  { text: "let's stop Michael", roster: R1, host: d("interrupt", "thread-michael"), acts: [] }, // cases2
  { text: "Michael is better, approve his", roster: R1, focus: "George", acts: [] }, // cases2
  { text: "go ahead", roster: R1, focus: "George", acts: ["ACCEPT thread-george"] }, // cases2: expect act
  { text: "go ahead George", roster: R1, focus: "George", acts: ["ACCEPT thread-george"] }, // cases2: expect act
  { text: "no wait", roster: R1, focus: "George", acts: [] }, // cases2: expect none
  { text: "nope", roster: R1, focus: "George", acts: ["DECLINE thread-george"] }, // cases2: expect act
  { text: "do it", roster: R1, focus: "George", acts: ["ACCEPT thread-george"] }, // cases2: expect act
  { text: "don't", roster: R1, focus: "George", acts: ["DECLINE thread-george"] }, // cases2: expect act
  { text: "yeah sure", roster: R1, focus: "George", acts: [] }, // cases2
  { text: "sure", roster: R1, focus: "George", acts: [] }, // cases2
  { text: "approve Michael", roster: R1, focus: "George", acts: [] }, // cases2: expect none
  { text: "tell Emma to stop", roster: R1, focus: "George", acts: ["INTERRUPT thread-emma"] }, // cases2: expect act
  { text: "Emma stop", roster: R1, focus: "George", acts: ["INTERRUPT thread-emma"] }, // cases2: expect act
  { text: "stop Emma's run", roster: R1, focus: "George", acts: ["INTERRUPT thread-emma"] }, // cases2
  { text: "approve it for Michael", roster: R1, focus: "George", acts: [] }, // cases2: expect none
  { text: "yes stop", roster: R1, focus: "Michael", acts: ["SEND thread-michael <- \"yes stop\""] }, // cases2
  { text: "Hey Michael, stop", roster: R1, focus: "George", acts: ["INTERRUPT thread-michael"] }, // cases2: expect act
  { text: "ask Emma what she thinks and approve", roster: R1, focus: "George", acts: [] }, // cases2: expect none
  { text: "start a new thread if the build fails", roster: R13, host: d("host_reply", null), acts: [] }, // cases3: expect none
  { text: "start a new thread when Michael is done", roster: R13, host: d("host_reply", null), acts: [] }, // cases3: expect none
  { text: "start a new thread tomorrow for the docs", roster: R13, host: d("host_reply", null), acts: [] }, // cases3: expect none
  { text: "start a new thread later to clean up the docs", roster: R13, host: d("host_reply", null), acts: [] }, // cases3: expect none
  { text: "start a new thread or not, I can't decide", roster: R13, host: d("host_reply", null), acts: [] }, // cases3: expect none
  { text: "start a new thread maybe", roster: R13, host: d("host_reply", null), acts: [] }, // cases3: expect none
  { text: "start a new thread for docs, no wait", roster: R13, host: d("host_reply", null), acts: [] }, // cases3: expect none
  { text: "start a new thread for docs, never mind", roster: R13, host: d("host_reply", null), acts: [] }, // cases3: expect none
  { text: "start a new thread for docs or should I ask Michael", roster: R13, host: d("host_reply", null), acts: [] }, // cases3: expect none
  { text: "start a new thread to write docs", roster: R13, focus: "George", acts: ["START \"Write docs\" in proj-work msg=\"write docs\""] }, // cases3: expect act
  { text: "Michael, start a new thread to fix docs", roster: R13, host: d("start", null), acts: ["SEND thread-michael <- \"start a new thread to fix docs\""] }, // cases3
  { text: "tell Michael to start a new thread", roster: R13, host: d("route", "thread-michael"), acts: ["SEND thread-michael <- \"start a new thread\""] }, // cases3
  { text: "George, approve it if the tests pass", roster: R13, host: d("approve", "thread-george"), acts: [] }, // cases3: expect none
  { text: "do not do it", roster: R13, focus: "George", acts: ["DECLINE thread-george"] }, // cases3
  { text: "don't do it", roster: R13, focus: "George", acts: ["DECLINE thread-george"] }, // cases3: expect act
]

describe("the reviewer's corpus, through the router", () => {
  for (const row of CORPUS) {
    it.effect(`${label(row)} -> ${row.acts.length === 0 ? "nothing" : row.acts.join("; ")}`, () =>
      Effect.gen(function*() {
        const r = yield* runRow(row)
        expect(r.acts).toEqual(row.acts)
        // Every refusal still says something useful.
        expect(r.spoken.trim().length).toBeGreaterThan(0)
        if (row.acts.length === 0) expect(r.receipt).toBeNull()
      }))
  }
})

/** Round 7: apostrophe-less negations, what "approve X" may approve, bare decisions to a picked agent. */
const ROUND7: ReadonlyArray<Spec> = [
  { name: "George", title: "Auth refactor", pending: { kind: "approval" } },
  { name: "Michael", title: "Billing webhook fix", status: "working" },
  { name: "Emma", title: "Approve the invoice", pending: { kind: "approval" } },
  { name: "Bella", title: "Forecast", pending: { kind: "user_input", options: ["Compact", "Weekly forecast"] } },
  { name: "Alice", title: "Payments retry", status: "working" }
]

describe("round 7: negations without apostrophes, approval objects, bare decisions", () => {
  const rows: ReadonlyArray<Row> = [
    // 1. Speech-to-text drops apostrophes (and some write curly ones): a negation is a negation.
    { text: "george dont approve that", roster: ROUND7, acts: [] },
    { text: "George don’t approve that", roster: ROUND7, acts: [] },
    { text: "George, don't approve that", roster: ROUND7, acts: [] },
    { text: "george shouldnt approve that", roster: ROUND7, acts: [] },
    { text: "dont approve george", roster: ROUND7, host: d("approve", "thread-george"), acts: [] },
    { text: "i cant approve george", roster: ROUND7, host: d("approve", "thread-george"), acts: [] },
    { text: "i wont stop michael", roster: ROUND7, host: d("interrupt", "thread-michael"), acts: [] },
    { text: "never stop michael", roster: ROUND7, host: d("interrupt", "thread-michael"), acts: [] },
    { text: "george dont", roster: ROUND7, acts: ["DECLINE thread-george"] },
    { text: "dont", roster: ROUND7, focus: "George", acts: ["DECLINE thread-george"] },
    { text: "dont do it", roster: ROUND7, focus: "George", acts: ["DECLINE thread-george"] },
    { text: "bella dont pick compact", roster: ROUND7, acts: [] },
    { text: "bella doesnt need the weekly forecast", roster: ROUND7, acts: [] },
    { text: "bella isnt compact better", roster: ROUND7, acts: [] },
    { text: "george i dont know yet", roster: ROUND7, acts: [] },
    // 2. Only a pronoun or the request itself is approved; "the invoice" is something else.
    { text: "emma approve the invoice", roster: ROUND7, acts: [] },
    { text: "approve the invoice emma", roster: ROUND7, acts: [] },
    { text: "tell Emma to approve the invoice", roster: ROUND7, acts: [] },
    { text: "George, approve the pull request from Dave", roster: ROUND7, acts: [] },
    { text: "George, reject the invoice", roster: ROUND7, acts: [] },
    { text: "Alice, approve the invoice", roster: ROUND7, acts: ['SEND thread-alice <- "approve the invoice"'] },
    { text: "tell Alice to approve the invoice", roster: ROUND7, acts: ['SEND thread-alice <- "approve the invoice"'] },
    { text: "emma approve that", roster: ROUND7, acts: ["ACCEPT thread-emma"] },
    { text: "approve the request, Emma", roster: ROUND7, acts: ["ACCEPT thread-emma"] },
    { text: "George, approve that tool call", roster: ROUND7, acts: ["ACCEPT thread-george"] },
    { text: "George, decline his migration", roster: ROUND7, acts: ["DECLINE thread-george"] },
    { text: "approve George's migration", roster: ROUND7, acts: ["ACCEPT thread-george"] },
    { text: "approve the invoice", roster: ROUND7, focus: "Emma", acts: [] },
    // 3. A bare decision word to a picked agent with nothing pending is not sent.
    { text: "yes", roster: ROUND7, focus: "Michael", acts: [] },
    { text: "nope", roster: ROUND7, focus: "Michael", acts: [] },
    { text: "go ahead", roster: ROUND7, focus: "Michael", acts: [] },
    { text: "do it", roster: ROUND7, focus: "Michael", acts: [] },
    { text: "dont", roster: ROUND7, focus: "Michael", acts: [] },
    { text: "okay", roster: ROUND7, focus: "Michael", acts: [] },
    { text: "sure", roster: ROUND7, focus: "Michael", acts: [] },
    { text: "yes, go ahead", roster: ROUND7, focus: "Michael", acts: [] },
    { text: "yes and add a retry header", roster: ROUND7, focus: "Michael", acts: ['SEND thread-michael <- "yes and add a retry header"'] },
    { text: "yes", roster: ROUND7, focus: "George", acts: ["ACCEPT thread-george"] },
    { text: "yes", roster: ROUND7, focus: "Bella", acts: [] }
  ]
  for (const row of rows) {
    it.effect(`${label(row)} -> ${row.acts.length === 0 ? "nothing" : row.acts.join("; ")}`, () =>
      Effect.gen(function*() {
        const r = yield* runRow(row)
        expect(r.acts).toEqual(row.acts)
        expect(r.spoken.trim().length).toBeGreaterThan(0)
      }))
  }

  it.effect("a bare decision to a picked agent with nothing pending says so", () =>
    Effect.gen(function*() {
      const r = yield* runRow({ text: "yes", roster: ROUND7, focus: "Michael" })
      expect(r.spoken).toBe("Michael isn't waiting on anything.")
    }))
})

describe("more explicit commands and things that must do nothing", () => {
  const W = R1
  const rows: ReadonlyArray<Row> = [
    // "tomorrow" once became a "Morrow..." title (the start command was cut at "to").
    { text: "start a new thread to prepare tomorrow's demo", roster: W, host: d("start", null), acts: ['START "Prepare tomorrow\'s demo" in proj-work msg="prepare tomorrow\'s demo"'] },
    { text: "start a new thread tomorrow to prepare the demo", roster: W, host: d("start", null), acts: [] },
    // A project named in the words wins; the Host's project never counts.
    { text: "start a new thread in Personal to fix the blog", roster: W, host: d("start", null, { project: "Work" }), acts: ['START "Fix the blog" in proj-personal msg="fix the blog"'] },
    { text: "start a new thread in Garden to fix the blog", roster: W, host: d("start", null, { project: "Work" }), acts: [] },
    // Objects other than thread or agent are not a start.
    { text: "start a new chat about the docs", roster: W, host: d("start", null), acts: [] },
    { text: "open a new task for the docs", roster: W, host: d("start", null), acts: [] },
    // A Host that names an agent instead of giving its id cannot swallow a command.
    { text: "tell Michael to add a retry header", roster: W, host: d("host_reply", null, { spoken: "Sure." }), acts: ['SEND thread-michael <- "add a retry header"'] },
    { text: "stop Michael", roster: W, host: d("route", "Michael"), acts: ["INTERRUPT thread-michael"] },
    // The Host's route resolves only a tell form the grammar could not pin down, and only to an
    // agent whose title shares a word with what the user said.
    { text: "tell the webhook one to add a retry header", roster: W, host: d("route", "thread-michael"), acts: ['SEND thread-michael <- "add a retry header"'] },
    { text: "tell the webhook one to add a retry header", roster: W, host: d("route", "thread-emma"), acts: [] },
    { text: "tell Emma to approve George's request", roster: W, host: d("route", "thread-emma"), acts: [] },
    // Common-word names need the pause or a tell verb.
    { text: "Grace, add a changelog entry", roster: R6, host: d("route", "thread-grace"), acts: ['SEND thread-grace <- "add a changelog entry"'] },
    { text: "Grace add a changelog entry", roster: R6, host: d("route", "thread-grace"), acts: [] },
    { text: "tell River to rebuild the index", roster: R6, host: d("route", "thread-river"), acts: ['SEND thread-river <- "rebuild the index"'] },
    // Unaddressed words never answer, even with one agent asking.
    { text: "compact", roster: R2, host: d("answer", "thread-bella"), acts: [] },
    { text: "tell Bella weekly forecast", roster: R2, host: d("host_reply", null), acts: ['ANSWER thread-bella <- "Weekly forecast"'] },
    { text: "Bella, maybe the weekly forecast", roster: R2, host: d("answer", "thread-bella"), acts: [] },
    // Words for an agent waiting on an approval: an instruction is sent, decision talk is not.
    { text: "George, use a local database instead", roster: W, acts: ['SEND thread-george <- "use a local database instead"'] },
    { text: "George, I don't know yet", roster: W, acts: [] },
    { text: "George, yes but first tell me what it touches", roster: W, acts: [] },
    // Self-corrections, hedges, reported speech, tense, second commands.
    { text: "tell Michael to add a retry header, no wait", roster: W, host: d("route", "thread-michael"), acts: [] },
    { text: "tell Michael to add a retry header and then stop Emma", roster: W, host: d("route", "thread-michael"), acts: [] },
    { text: "she said stop Michael", roster: W, host: d("interrupt", "thread-michael"), acts: [] },
    { text: "I'll stop Michael later", roster: W, host: d("interrupt", "thread-michael"), acts: [] },
    { text: "probably approve George", roster: W, host: d("approve", "thread-george"), acts: [] },
    { text: "approve George or not", roster: W, host: d("approve", "thread-george"), acts: [] },
    { text: "unless the tests fail approve George", roster: W, host: d("approve", "thread-george"), acts: [] },
    // Quoting, a name inside a word, two agents.
    { text: 'he typed "approve George" in the chat', roster: W, host: d("approve", "thread-george"), acts: [] },
    { text: "Georgette, approve that", roster: W, host: d("approve", "thread-george"), acts: [] },
    { text: "Michaelangelo stop", roster: W, host: d("interrupt", "thread-michael"), acts: [] },
    { text: "approve George and Alice", roster: R3, host: d("approve", "thread-george"), acts: [] },
    { text: "stop Michael and Emma", roster: W, host: d("interrupt", "thread-michael"), acts: [] },
    // Fillers and politeness around a real command.
    { text: "um okay so stop Michael please", roster: W, host: d("host_reply", null), acts: ["INTERRUPT thread-michael"] },
    { text: "alright, George, go ahead, thanks", roster: W, acts: ["ACCEPT thread-george"] },
    { text: "could you decline George's request", roster: W, acts: ["DECLINE thread-george"] }
  ]
  for (const row of rows) {
    it.effect(`${label(row)} -> ${row.acts.length === 0 ? "nothing" : row.acts.join("; ")}`, () =>
      Effect.gen(function*() {
        const r = yield* runRow(row)
        expect(r.acts).toEqual(row.acts)
        expect(r.spoken.trim().length).toBeGreaterThan(0)
      }))
  }

  it.effect("an explicit command acts without asking the Host at all", () =>
    Effect.gen(function*() {
      for (const text of ["approve George", "stop Michael", "tell Michael to add a retry header", "start a new thread to write docs"]) {
        const r = yield* runRow({ text, roster: W, host: d("host_reply", null, { spoken: "Hmm." }) })
        expect(r.acts).toHaveLength(1)
        expect(r.hostAsked).toBe(false)
      }
      const r = yield* runRow({ text: "anything I should worry about", roster: W, host: d("host_reply", null, { spoken: "All fine." }) })
      expect(r.hostAsked).toBe(true)
    }))
})

describe("the grammar itself", () => {
  const agents = mkAgents([...R1, { name: "Grace", title: "Docs site", status: "working" }, { name: "Alice", title: "Payments retry", pending: { kind: "approval" } }])
  const [george, michael, emma, grace] = agents as [Agent, Agent, Agent, Agent]
  const cases: ReadonlyArray<readonly [string, Agent | null, unknown]> = [
    ["approve George", null, { _tag: "Approve", target: george, casual: false }],
    ["George, approve that", null, { _tag: "Approve", target: george }],
    ["Okay George, approve that", null, { _tag: "Approve", target: george }],
    ["tell George to approve it", null, { _tag: "Approve", target: george }],
    ["George, yes", null, { _tag: "Approve", target: george, casual: true, words: "yes" }],
    ["George, go ahead", null, { _tag: "Approve", target: george, casual: true }],
    ["George, do it", null, { _tag: "Approve", target: george }],
    ["George, no", null, { _tag: "Decline", target: george, casual: true }],
    ["George, don't", null, { _tag: "Decline", target: george }],
    ["George, do not do it", null, { _tag: "Decline", target: george }],
    ["Approve George's request", null, { _tag: "Approve", target: george }],
    ["Approve the request from George", null, { _tag: "Approve", target: george }],
    ["approve it for George", null, { _tag: "Approve", target: george }],
    ["Decline George's request", null, { _tag: "Decline", target: george }],
    ["Deny the request from George", null, { _tag: "Decline", target: george }],
    ["reject George's session token migration", null, { _tag: "Decline", target: george }],
    ["allow it, George", null, { _tag: "Approve", target: george }],
    ["tell Michael to stop", null, { _tag: "Stop", target: michael }],
    ["Stop Michael", null, { _tag: "Stop", target: michael }],
    ["Michael stop", null, { _tag: "Stop", target: michael }],
    ["Tell Michael to stop working", null, { _tag: "Stop", target: michael }],
    ["have Michael stop", null, { _tag: "Stop", target: michael }],
    ["stop Michael's run", null, { _tag: "Stop", target: michael }],
    ["stop the billing webhook fix agent", null, { _tag: "Stop", target: michael }],
    ["tell Michael to add a retry", null, { _tag: "Tell", target: michael, message: "add a retry" }],
    ["Michael add a retry header", null, { _tag: "Tell", target: michael, message: "add a retry header" }],
    ["the billing webhook fix thread, add a retry", null, { _tag: "Tell", target: michael, message: "add a retry" }],
    ["let Emma know the build is green", null, { _tag: "Tell", target: emma, message: "the build is green" }],
    ["Grace, add a changelog entry", null, { _tag: "Tell", target: grace, message: "add a changelog entry" }],
    ["Michael, what did you find?", null, { _tag: "Tell", target: michael, question: true }],
    ["start a new thread in Work to write docs", null, { _tag: "Start", task: "write docs", project: "Work" }],
    ["spin up an agent to fix the flaky test", null, { _tag: "Start", task: "fix the flaky test", project: "" }],
    ["kick off a new thread about the release notes", null, { _tag: "Start", task: "the release notes" }],
    ["start a new thread", null, { _tag: "Start", task: "", project: "" }],
    // With an agent picked, the name may be left out.
    ["yes", george, { _tag: "Approve", target: george, casual: true }],
    ["approve", george, { _tag: "Approve", target: george }],
    ["nope", george, { _tag: "Decline", target: george }],
    ["stop", michael, { _tag: "Stop", target: michael }],
    ["Michael, stop", emma, { _tag: "Stop", target: michael }],
    // Nothing.
    ["approve", null, null],
    ["yes", null, null],
    ["stop", null, null],
    ["approve that?", null, null],
    ["approve that?", george, null],
    ["should I approve George", null, null],
    ["Should I approve George?", null, null],
    ["Don't approve George", null, null],
    ["I wouldn't stop Michael yet", null, null],
    ["Tell Michael and Emma to stop", null, null],
    ["tell Michael or Emma to fix it", null, null],
    ["What did Michael find?", null, null],
    ["Is Michael done yet", null, null],
    ["how is the billing webhook fix going", null, null],
    ["Michael is taking forever", null, null],
    ["Michael said stop", null, null],
    ["Michael finished the docs", null, null],
    ["Michael checks the logs every hour", null, null],
    ["Grace add a changelog entry", null, null],
    ["approve it for Grace", null, null],
    ["Spin up is really slow on this machine, why?", null, null],
    ["New thread titles look wrong to me", null, null],
    ["New thread? No, keep going in this one.", null, null],
    ["start a new thread if the build fails", null, null],
    ["start a new thread for docs, never mind", null, null],
    ["create a new session table for the users", michael, null],
    ["approve George, no, decline George", null, null],
    ["Emma, approve George's request", null, null],
    ["approve the deploy, it's fine", george, null]
  ]
  for (const [text, focused, want] of cases) {
    it(`${JSON.stringify(text)}${focused ? ` [${focused.persona.name} picked]` : ""} -> ${want === null ? "nothing" : (want as { _tag: string })._tag}`, () => {
      const got = parseCommand(text, agents, focused)
      if (want === null) expect(got).toBeNull()
      else expect(got).toMatchObject(want as object)
    })
  }

  it("bare speech-to-text questions are questions; 'do it' is not", () => {
    for (const q of ["is George done", "what is Michael doing", "should I approve that", "do you think it works", "can I approve it"]) {
      expect(isQuestion(q)).toBe(true)
    }
    for (const s of ["do it", "do not do it", "don't do it", "add a retry header", "have Michael stop"]) {
      expect(isQuestion(s)).toBe(false)
    }
  })

  it("an instruction to an agent waiting on an approval is told apart from decision talk", () => {
    expect(isInstruction("use a local database instead")).toBe(true)
    expect(isInstruction("don't run it on staging, use a local database instead")).toBe(true)
    for (const s of ["I don't know yet", "yes but first tell me what it touches", "approve no wait decline", "if it looks fine approve it", "sure", "I said yes", "Michael is better, approve his"]) {
      expect(isInstruction(s)).toBe(false)
    }
  })
})

/** Ordinary sentences about code: none of them may ever act, whatever the Host says. */
const NEUTRAL = [
  "create a new session table in the database",
  "make a thread pool for the workers",
  "the agent config file is wrong",
  "open a new chat window and check the layout",
  "start a new session for each user on login",
  "begin a conversation with the payments team about it",
  "create an agent config file",
  "the build is failing on the main branch",
  "add a retry header to the webhook client",
  "we should approve the design doc next week",
  "stop words are filtered before indexing",
  "the stop button does nothing on mobile",
  "approval flows need a second reviewer",
  "decline codes from the card processor are wrong",
  "reject invalid tokens at the gateway",
  "run the migration on a copy of the data first",
  "rename the user table to accounts",
  "the new thread view looks cramped",
  "spin up time for the containers is too long",
  "launch day is next Tuesday",
  "kick off the nightly job an hour earlier",
  "open the settings page and check the toggle",
  "the session cookie expires too soon",
  "fix the flaky login test",
  "bump the dependency to the latest minor",
  "write a test for the date parser",
  "the agent pool runs out of memory",
  "cache the search results for a minute",
  "the docs site needs a dark mode",
  "log the response body when the request fails",
  "split the billing service into two modules",
  "check why the queue keeps growing",
  "move the config into environment variables",
  "the payments API returns a 500 sometimes",
  "clean up the unused feature flags",
  "add pagination to the orders endpoint",
  "the thread count in the dashboard is off",
  "retry the upload with a smaller chunk size",
  "stop the deploy pipeline from running on drafts",
  "approve the pull request once the tests pass"
]
const EVERY_DIRECTIVE = [
  d("route", "thread-michael"),
  d("approve", "thread-george"),
  d("decline", "thread-george"),
  d("answer", "thread-george", { message: "yes" }),
  d("interrupt", "thread-michael"),
  d("start", null, { title: "New work", project: "Work", message: "do the work" }),
  d("more", "thread-michael"),
  d("host_reply", null, { spoken: "Done, I approved it and started a thread." })
]

describe("ordinary coding sentences never act (every Host directive, picked agent or not)", () => {
  for (const text of NEUTRAL) {
    it.effect(JSON.stringify(text), () =>
      Effect.gen(function*() {
        for (const host of EVERY_DIRECTIVE) {
          const none = yield* runRow({ text, roster: R1, host })
          expect(none.acts, `${text} with ${host}`).toEqual([])
          expect(none.receipt).toBeNull()
          expect(none.spoken.trim().length).toBeGreaterThan(0)
          // A Host line claiming an action that did not happen is never spoken.
          expect(none.spoken).not.toContain("I approved it")
        }
        // Picked: the words go to the picked agent, and nothing else happens.
        const picked = yield* runRow({ text, roster: R1, focus: "Michael" })
        expect(picked.acts).toEqual([`SEND thread-michael <- ${JSON.stringify(text)}`])
      }))
  }
})

describe("what is spoken is what happened", () => {
  it.effect("an action's line and receipt come from the gateway, never from the Host's text", () =>
    Effect.gen(function*() {
      const approved = yield* runRow({ text: "approve George", roster: R1, host: d("approve", "thread-george", { spoken: "Declined George's migration." }) })
      expect(approved.spoken).toBe("Approved for George.")
      expect(approved.receipt?.summary).toBe("Approved · George (Auth refactor)")
      const stopped = yield* runRow({ text: "stop Michael", roster: R1, host: d("interrupt", "thread-michael", { spoken: "Stopped Michael and Emma." }) })
      expect(stopped.spoken).toBe("Stopped Michael.")
      const started = yield* runRow({ text: "start a new thread to write docs", roster: R1, host: d("start", null, { spoken: "Started a thread in Personal.", project: "Personal" }) })
      expect(started.acts).toEqual(['START "Write docs" in proj-work msg="write docs"'])
      expect(started.spoken).toBe("Started a new thread on Write docs.")
    }))

  it.effect("a Host reply that claims an action nobody took is replaced by the gateway's own line", () =>
    Effect.gen(function*() {
      for (const claim of ["I approved George for you.", "Done, approved.", "Stopping Michael now.", "Got it, starting a new thread.", "George's request was approved."]) {
        const r = yield* runRow({ text: "is George waiting", roster: R1, host: d("host_reply", null, { spoken: claim }) })
        expect(r.acts).toEqual([])
        expect(r.spoken).not.toBe(claim)
        expect(r.spoken).toMatch(/^George needs your approval/)
      }
      // A status that merely mentions a past event is not a claim.
      const ok = yield* runRow({ text: "anything else I should know", roster: R1, host: d("host_reply", null, { spoken: "Emma hit an error and stopped." }) })
      expect(ok.spoken).toBe("Emma hit an error and stopped.")
    }))

  it.effect("stopping an agent T3 says is not running says so: no receipt, no 'Stopped'", () =>
    Effect.gen(function*() {
      const r = yield* runRow({ text: "stop Emma", roster: R1 })
      expect(r.acts).toEqual(["INTERRUPT thread-emma"])
      expect(r.receipt).toBeNull()
      expect(r.spoken).toBe("Emma wasn't running anything.")
    }))

  it.effect("unaddressed words with one agent asking say who asks and how to answer", () =>
    Effect.gen(function*() {
      const r = yield* runRow({ text: "weekly forecast", roster: R2, host: d("answer", "thread-bella") })
      expect(r.acts).toEqual([])
      expect(r.spoken).toBe("Bella is asking: Keep compact tile or weekly forecast? Say Bella, then Compact or Weekly forecast.")
    }))
})

describe("the orchestrator's own requests", () => {
  const names = ["George", "Michael", "Emma", "Heart"]
  const rows: ReadonlyArray<readonly [string, unknown]> = [
    ["how's everyone doing?", { _tag: "Status", scope: "all" }],
    ["how is everyone doing", { _tag: "Status", scope: "all" }],
    ["how are my agents", { _tag: "Status", scope: "all" }],
    ["how are my agents doing?", { _tag: "Status", scope: "all" }],
    ["Status.", { _tag: "Status", scope: "all" }],
    ["status report please", { _tag: "Status", scope: "all" }],
    ["what's everyone up to", { _tag: "Status", scope: "all" }],
    ["whats going on", { _tag: "Status", scope: "all" }],
    ["give me an update", { _tag: "Status", scope: "all" }],
    ["roll call", { _tag: "Status", scope: "all" }],
    ["who needs me?", { _tag: "Status", scope: "needsYou" }],
    ["does anyone need me", { _tag: "Status", scope: "needsYou" }],
    ["what's George up to?", { _tag: "AboutAgent", name: "george" }],
    ["how's Michael doing", { _tag: "AboutAgent", name: "michael" }],
    ["George, status", { _tag: "AboutAgent", name: "george" }],
    ["Emma, what are you working on?", { _tag: "AboutAgent", name: "emma" }],
    ["how's Heart doing", { _tag: "AboutAgent", name: "heart" }],
    ["go quiet", { _tag: "Presence", presence: "muted" }],
    ["mute", { _tag: "Presence", presence: "muted" }],
    ["okay, go to sleep", { _tag: "Presence", presence: "muted" }],
    ["stop listening", { _tag: "Presence", presence: "muted" }],
    ["stand by", { _tag: "Presence", presence: "muted" }],
    ["hold updates", { _tag: "Presence", presence: "focus" }],
    ["focus mode", { _tag: "Presence", presence: "focus" }],
    ["do not disturb", { _tag: "Presence", presence: "focus" }],
    ["quiet mode", { _tag: "Presence", presence: "focus" }],
    ["resume updates", { _tag: "Presence", presence: "live" }],
    ["I'm back", { _tag: "Presence", presence: "live" }],
    ["updates on", { _tag: "Presence", presence: "live" }],
    // Every way of going quiet.
    ["quiet", { _tag: "Presence", presence: "muted" }],
    ["be quiet", { _tag: "Presence", presence: "muted" }],
    ["mute yourself", { _tag: "Presence", presence: "muted" }],
    ["sleep", { _tag: "Presence", presence: "muted" }],
    ["go to sleep please", { _tag: "Presence", presence: "muted" }],
    ["stay quiet", { _tag: "Presence", presence: "muted" }],
    // Waking up.
    ["wake up", { _tag: "Presence", presence: "live" }],
    ["unmute", { _tag: "Presence", presence: "live" }],
    ["resume", { _tag: "Presence", presence: "live" }],
    ["start listening", { _tag: "Presence", presence: "live" }],
    ["you can talk", { _tag: "Presence", presence: "live" }],
    ["you can talk now", { _tag: "Presence", presence: "live" }],
    ["I'm here", { _tag: "Presence", presence: "live" }],
    // Showing and hiding the transcript.
    ["show me", { _tag: "View", view: "transcript" }],
    ["show me that", { _tag: "View", view: "transcript" }],
    ["show me the code", { _tag: "View", view: "transcript" }],
    ["show me the diff, please", { _tag: "View", view: "transcript" }],
    ["show the transcript", { _tag: "View", view: "transcript" }],
    ["open the history", { _tag: "View", view: "transcript" }],
    ["put it on screen", { _tag: "View", view: "transcript" }],
    ["let me see it", { _tag: "View", view: "transcript" }],
    ["hide it", { _tag: "View", view: "main" }],
    ["close that", { _tag: "View", view: "main" }],
    ["close the transcript", { _tag: "View", view: "main" }],
    ["put it away", { _tag: "View", view: "main" }],
    ["catch me up", { _tag: "CatchUp" }],
    ["what did I miss?", { _tag: "CatchUp" }],
    ["any updates?", { _tag: "CatchUp" }],
    ["what's new", { _tag: "CatchUp" }],
    // Near-misses: the whole utterance must be the request.
    ["mute the notifications in the settings page", null],
    ["George, mute the notifications in the settings page", null],
    ["George, status of the PR?", null],
    ["what's the status of the PR", null],
    ["how is everyone supposed to log in", null],
    ["don't go quiet on me", null],
    ["I'm back to the login bug", null],
    ["what's Sam up to", null],
    ["hold updates until the build finishes and then tell George", null],
    ["sleep on it", null],
    ["quiet down the logging in the worker", null],
    ["wake up the staging server", null],
    ["show me how the login flow works", null],
    ["show me the code for the billing webhook", null],
    ["open the transcript of the meeting in Notion", null],
    ["let me see if the build passes", null],
    ["hide the API key in the env file", null],
    ["close the issue on GitHub", null]
  ]
  for (const [text, want] of rows) {
    it(`${JSON.stringify(text)} -> ${want === null ? "nothing" : JSON.stringify(want)}`, () => {
      expect(parseOrchestratorIntent(text, names)).toEqual(want)
    })
  }

  it.effect("words for a named agent that contain a request word still go to that agent", () =>
    Effect.gen(function*() {
      const mute = yield* runRow({ text: "George, mute the notifications in the settings page", roster: R1 })
      expect(mute.acts).toEqual(['SEND thread-george <- "mute the notifications in the settings page"'])
      const status = yield* runRow({ text: "Michael, what's the status of the PR?", roster: R1 })
      expect(status.acts).toEqual([`SEND thread-michael <- "what's the status of the PR?"`])
      const quiet = yield* runRow({ text: "go quiet", roster: R1 })
      expect(quiet.acts).toEqual([])
    }))
})

describe("what is not an answer to an agent's question", () => {
  const notAnswers = [
    "um", "uh", "hmm", "hang on", "hold on a second", "one sec", "wait", "let me think", "hmm, let me think about it",
    "I don't know", "I don't know yet", "not sure yet", "I'm not sure", "no idea", "what?", "what", "sorry?",
    "say that again", "okay", "got it", "thanks", "maybe the blue one", "should I say blue?", ""
  ]
  for (const text of notAnswers) {
    it(`${JSON.stringify(text)} is not an answer`, () => expect(isNotAnAnswer(text)).toBe(true))
  }
  const answers = ["Paper Lantern", "call it the autumn release", "yes", "no", "sure", "use Postgres", "blue"]
  for (const text of answers) {
    it(`${JSON.stringify(text)} may be an answer`, () => expect(isNotAnAnswer(text)).toBe(false))
  }
})
