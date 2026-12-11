import { mkdirSync } from "node:fs"
import {
  ActionReceipt,
  type Agent,
  AgentId,
  type Environment,
  NotSpokenAttachment,
  SpeechError
} from "@swa/protocol"
import { Context, Effect, Layer, Ref, Semaphore } from "effect"
import { GatewayStore } from "../store/GatewayStore.ts"
import { T3Client, type T3ModelSelection } from "./T3Client.ts"

export interface SpokenNarration {
  readonly shortSpoken: string
  readonly fullSpoken: string
  readonly canExpandMore: boolean
  readonly attachments: ReadonlyArray<NotSpokenAttachment>
}

const CODE_BLOCK_RE = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g
const PATH_RE = /\b(?:src|packages|apps|migrations|ios|macos)\/[A-Za-z0-9._/-]+\.[a-zA-Z0-9]+\b/g

/**
 * Turns raw agent markdown into clean spoken text (1-3 sentences for the short pass,
 * full plain prose for "more") and extracts code/diffs/paths into collapsible
 * NotSpokenAttachments — never reads code, diffs, or file paths aloud.
 */
export const sanitizeForSpeech = (raw: string): SpokenNarration => {
  const attachments: Array<NotSpokenAttachment> = []
  let withoutCode = raw.replace(CODE_BLOCK_RE, (_match, lang: string, body: string) => {
    const isDiff = lang.toLowerCase() === "diff" || body.includes("@@ ")
    attachments.push(
      new NotSpokenAttachment({
        kind: isDiff ? "diff" : "code",
        label: isDiff ? "diff" : lang ? `${lang} snippet` : "code snippet",
        body: body.trim()
      })
    )
    return " "
  })

  const foundPaths = Array.from(new Set(withoutCode.match(PATH_RE) ?? []))
  if (foundPaths.length > 0) {
    attachments.push(
      new NotSpokenAttachment({
        kind: "paths",
        label: `${foundPaths.length} file path${foundPaths.length === 1 ? "" : "s"}`,
        body: foundPaths.join("\n")
      })
    )
    withoutCode = withoutCode.replace(
      /(?:Modified|Updated|Files|Changed)\s*:\s*[^\n]+/gi,
      ""
    )
    withoutCode = withoutCode.replace(PATH_RE, "that file")
  }

  const cleaned = withoutCode
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^[#>*\-\s]+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim()

  if (!cleaned) {
    return {
      shortSpoken: "Done — the full code diff is in your transcript.",
      fullSpoken: "Done — the full code diff is in your transcript.",
      canExpandMore: false,
      attachments
    }
  }

  const sentences = cleaned
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean)

  const shortCount = Math.min(2, sentences.length)
  const shortSpoken = sentences.slice(0, shortCount).join(" ")
  const fullSpoken = sentences.join(" ")
  const canExpandMore = sentences.length > shortCount

  return { shortSpoken, fullSpoken, canExpandMore, attachments }
}


export interface HostRouteResult {
  readonly speaker: "host" | "agent"
  readonly agent: Agent | null
  readonly narration: SpokenNarration
  readonly receipt: ActionReceipt | null
  /** Set when a message went to an agent: the gateway speaks that run's reply when it settles. */
  readonly awaitReply?: { readonly threadId: AgentId; readonly runId: string } | undefined
}

export const HOST_THREAD_TITLE = "[SpeakWithAgents Host]"
export const HOST_PROJECT_TITLE = "SpeakWithAgents Host"
const KV_HOST_PROJECT = "host.projectId"
const KV_HOST_THREAD = "host.threadId"

const STANDING_INSTRUCTION = [
  "You are the SpeakWithAgents Host, the voice router for the user's T3 Code agent threads.",
  "Never use tools of any kind: do not read or write files, run commands, or call MCP tools.",
  "Answer every message with exactly one JSON object and nothing else, no prose and no code fence:",
  '{"action":"route"|"approve"|"answer"|"interrupt"|"start"|"more"|"host_reply","agentId":string|null,"message":string,"spoken":string}',
  "- route: pass `message` to the agent `agentId` (this interrupts it if busy).",
  "- approve / answer / interrupt: act on the agent `agentId` right away; no confirmation.",
  "- start: start a new thread; `message` is its task.",
  "- more: expand the last update from `agentId`.",
  "- host_reply: just answer the user yourself in `spoken` (status questions, small talk).",
  "`spoken` is 1-2 natural spoken sentences, never code, diffs, file paths or ids."
].join("\n")

const buildHostPrompt = (heardText: string, agents: ReadonlyArray<Agent>): string => {
  const roster = agents
    .map(
      (a) =>
        `- ${a.persona.name} (id=${a.id}, project="${a.projectName}", title="${a.title}", status=${a.status}${
          a.pending ? `, pending=${a.pending.kind} "${a.pending.summary}"` : ""
        })`
    )
    .join("\n")
  return [
    STANDING_INSTRUCTION,
    "",
    `Agents:\n${roster || "(none)"}`,
    "",
    `User said: "${heardText}"`
  ].join("\n")
}

interface HostDirective {
  readonly action: "route" | "approve" | "answer" | "interrupt" | "start" | "more" | "host_reply"
  readonly agentId?: string | null
  readonly message?: string
  readonly spoken?: string
}

const DIRECTIVE_ACTIONS = ["route", "approve", "answer", "interrupt", "start", "more", "host_reply"] as const

export const parseDirective = (raw: string): HostDirective | null => {
  const match = raw.match(/\{[\s\S]*\}/)
  if (!match) return null
  try {
    const parsed = JSON.parse(match[0]) as Partial<HostDirective>
    if (parsed.action && (DIRECTIVE_ACTIONS as ReadonlyArray<string>).includes(parsed.action)) {
      return {
        action: parsed.action,
        agentId: parsed.agentId ?? null,
        message: typeof parsed.message === "string" ? parsed.message : "",
        spoken: typeof parsed.spoken === "string" ? parsed.spoken : ""
      }
    }
  } catch {
    return null
  }
  return null
}

export class HostRouter extends Context.Service<HostRouter, {
  readonly routeUtterance: (args: {
    readonly heardText: string
    readonly focusAgentId: AgentId | null
    readonly agents: ReadonlyArray<Agent>
  }) => Effect.Effect<HostRouteResult, SpeechError>
  readonly expandLastMore: (
    agentId: AgentId | null,
    agents: ReadonlyArray<Agent>
  ) => Effect.Effect<HostRouteResult, SpeechError>
  /** Spoken summary of the agent's latest reply (of `runId` when given). */
  readonly summarizeAgent: (agent: Agent, runId?: string) => Effect.Effect<SpokenNarration, SpeechError>
  /** The Host's own T3 project, once known; its threads are never listed as agents. */
  readonly hostProjectId: () => Effect.Effect<string | undefined>
}>()("swa/HostRouter") {}

export interface HostRouterOptions {
  readonly environment: Environment
  /** Override: use this project for the Host thread instead of creating one. */
  readonly hostProjectId: string | undefined
  /** Override: use this thread as the Host. */
  readonly hostThreadId: string | undefined
  readonly demoMode: boolean
  /** Empty directory the Host project points at, so the Host has no codebase to touch. */
  readonly hostWorkspace: string
  readonly hostModel: T3ModelSelection
  /** How long to wait for the Host's directive before falling back. */
  readonly hostTimeoutMs: number
}

const matchNamedAgent = (text: string, agents: ReadonlyArray<Agent>): Agent | undefined => {
  const lower = text.toLowerCase()
  return (
    agents.find((a) => new RegExp(`\\b${a.persona.name.toLowerCase()}\\b`).test(lower)) ??
    agents.find((a) => a.title.length > 3 && lower.includes(a.title.toLowerCase()))
  )
}

const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length
const APPROVE_RE = /\b(approve|approved|go ahead|yes|yep|run it|accept|allow it|do it)\b/i
const DECLINE_RE = /\b(decline|deny|reject|don'?t|no|nope)\b/i
const STOP_RE = /\b(stop|cancel|abort|interrupt|halt)\b/i
const START_RE = /\b(start a new|new thread|spin up)\b/i
const STATUS_RE = /\b(what'?s .* up to|status|update|summary|hear)\b/i
const MORE_RE = /^(?:more|tell me more|expand|details?)[.!?]*$/i

const withNotice = (notice: string, narration: SpokenNarration): SpokenNarration => ({
  ...narration,
  shortSpoken: `${notice} ${narration.shortSpoken}`,
  fullSpoken: `${notice} ${narration.fullSpoken}`
})

export const HostRouterLive = (
  options: HostRouterOptions
): Layer.Layer<HostRouter, never, T3Client | GatewayStore> =>
  Layer.effect(
    HostRouter,
    Effect.gen(function*() {
      const t3 = yield* T3Client
      const store = yield* GatewayStore
      const hostThreadRef = yield* Ref.make<AgentId | null>(
        options.hostThreadId ? AgentId.make(options.hostThreadId) : null
      )
      const hostProjectRef = yield* Ref.make<string | undefined>(
        options.hostProjectId ?? (yield* store.getKv(KV_HOST_PROJECT))
      )
      const hostLock = yield* Semaphore.make(1)
      const lastDetailRef = yield* Ref.make<Map<string, { readonly agent: Agent; readonly narration: SpokenNarration }>>(
        new Map()
      )
      const lastSpokenAgentIdRef = yield* Ref.make<AgentId | null>(null)

      const hostError = (e: { readonly reason: string }) => new SpeechError({ stage: "host", reason: e.reason })

      /** The dedicated Host project (workspace: an empty directory), created once. */
      const ensureHostProject = (): Effect.Effect<string, SpeechError> =>
        Effect.gen(function*() {
          if (options.hostProjectId) return options.hostProjectId
          const projects = yield* t3.listProjects().pipe(Effect.mapError(hostError))
          const known = yield* Ref.get(hostProjectRef)
          const existing =
            (known ? projects.find((p) => p.projectId === known) : undefined) ??
            projects.find((p) => p.path === options.hostWorkspace)
          if (existing) {
            if (existing.projectId !== known) {
              yield* Ref.set(hostProjectRef, existing.projectId)
              yield* store.setKv(KV_HOST_PROJECT, existing.projectId)
            }
            return existing.projectId
          }
          yield* Effect.sync(() => mkdirSync(options.hostWorkspace, { recursive: true }))
          const created = yield* t3
            .createProject({
              title: HOST_PROJECT_TITLE,
              workspaceRoot: options.hostWorkspace,
              defaultModelSelection: options.hostModel
            })
            .pipe(Effect.mapError(hostError))
          yield* Effect.logInfo(`[host] created Host project ${created}`)
          yield* Ref.set(hostProjectRef, created)
          yield* store.setKv(KV_HOST_PROJECT, created)
          return created
        })

      /** The Host thread: persisted id, else found by title in the Host project, else launched. */
      const ensureHostThread = (): Effect.Effect<AgentId, SpeechError> =>
        Effect.gen(function*() {
          const cached = yield* Ref.get(hostThreadRef)
          if (cached) return cached
          const stored = yield* store.getKv(KV_HOST_THREAD)
          if (stored) {
            const thread = yield* t3.getThread(AgentId.make(stored)).pipe(Effect.option)
            if (thread._tag === "Some" && !thread.value.archived) {
              yield* Ref.set(hostThreadRef, thread.value.threadId)
              return thread.value.threadId
            }
          }
          const projectId = yield* ensureHostProject()
          const found = (yield* t3
            .listThreads({ projectId, titleContains: HOST_THREAD_TITLE, limit: 20 })
            .pipe(Effect.mapError(hostError))).find((t) => t.title === HOST_THREAD_TITLE && !t.archived)
          const hostId = found
            ? found.threadId
            : yield* t3
              .launchThread({
                projectId,
                title: HOST_THREAD_TITLE,
                message: `${STANDING_INSTRUCTION}\n\nReply now with {"action":"host_reply","agentId":null,"message":"","spoken":"Ready."}`,
                modelSelection: options.hostModel,
                // Tool calls would need an approval nobody gives, so a stray tool call stalls
                // (and the gateway falls back) instead of acting.
                runtimeMode: "approval-required"
              })
              .pipe(
                Effect.mapError(hostError),
                Effect.tap((id) => Effect.logInfo(`[host] launched Host thread ${id}`))
              )
          yield* Ref.set(hostThreadRef, hostId)
          yield* store.setKv(KV_HOST_THREAD, hostId)
          return hostId
        })

      /** Sends the prompt to the Host and waits for that run's reply (one at a time). */
      const askHost = (prompt: string): Effect.Effect<HostDirective | null, SpeechError> =>
        hostLock.withPermits(1)(
          Effect.gen(function*() {
            const hostId = yield* ensureHostThread()
            const { runId } = yield* t3
              .sendMessage({ threadId: hostId, message: prompt, mode: "restart", freshContext: true })
              .pipe(Effect.mapError(hostError))
            const waited = yield* t3
              .waitForRun({ threadId: hostId, runId, timeoutMs: options.hostTimeoutMs })
              .pipe(Effect.mapError(hostError))
            if (waited.timedOut) {
              return yield* Effect.fail(new SpeechError({ stage: "host", reason: "Host timed out" }))
            }
            const msgs = yield* t3.readThreadMessages(hostId, 6).pipe(Effect.mapError(hostError))
            const reply = msgs.filter((m) => m.role === "assistant" && (!runId || m.runId === runId)).at(-1)
            return reply ? parseDirective(reply.text) : null
          })
        )

      const summarizeAgent = (agent: Agent, runId?: string): Effect.Effect<SpokenNarration, SpeechError> =>
        Effect.gen(function*() {
          const msgs = yield* t3.readThreadMessages(agent.id, 8).pipe(Effect.mapError(hostError))
          const assistant = msgs.filter((m) => m.role === "assistant")
          const latest = (runId ? assistant.filter((m) => m.runId === runId).at(-1) : undefined) ?? assistant.at(-1)
          const raw = latest?.text ?? (agent.pending?.summary ?? `${agent.title} is ${agent.status}.`)
          const narration = sanitizeForSpeech(raw)
          yield* Ref.update(lastDetailRef, (m) => new Map(m).set(agent.id, { agent, narration }))
          yield* Ref.set(lastSpokenAgentIdRef, agent.id)
          return narration
        })

      const receipt = (
        kind: ActionReceipt["kind"],
        summary: string,
        heardText: string,
        agentId: AgentId | null,
        agentName: string
      ) =>
        new ActionReceipt({
          id: crypto.randomUUID(),
          kind,
          summary,
          heardText,
          agentId,
          agentName,
          environment: options.environment,
          timestampMs: Date.now()
        })

      const approve = (target: Agent, decision: "accept" | "decline", heardText: string, spoken?: string) =>
        Effect.gen(function*() {
          yield* t3
            .respondApproval({ threadId: target.id, requestId: target.pending!.requestId, decision })
            .pipe(Effect.mapError(hostError))
          const verb = decision === "accept" ? "Approved" : "Declined"
          return {
            speaker: "host" as const,
            agent: target,
            narration: sanitizeForSpeech(
              spoken || (decision === "accept"
                ? `Approved for ${target.persona.name}.`
                : `Declined for ${target.persona.name}.`)
            ),
            receipt: receipt("approved", `${verb} · ${target.persona.name} (${target.title})`, heardText, target.id, target.persona.name)
          }
        })

      const answer = (target: Agent, text: string, heardText: string, spoken?: string) =>
        Effect.gen(function*() {
          yield* t3
            .answerQuestion({ threadId: target.id, requestId: target.pending!.requestId, answer: text })
            .pipe(Effect.mapError(hostError))
          return {
            speaker: "host" as const,
            agent: target,
            narration: sanitizeForSpeech(spoken || `Sent your answer to ${target.persona.name}.`),
            receipt: receipt("answered", `Answered ${target.persona.name} · ${target.title}`, heardText, target.id, target.persona.name)
          }
        })

      const interrupt = (target: Agent, heardText: string, spoken?: string) =>
        Effect.gen(function*() {
          yield* t3.interruptThread(target.id, `Voice interrupt: ${heardText}`).pipe(Effect.mapError(hostError))
          return {
            speaker: "host" as const,
            agent: target,
            narration: sanitizeForSpeech(spoken || `Stopped ${target.persona.name}.`),
            receipt: receipt("interrupted", `Interrupted ${target.persona.name} · ${target.title}`, heardText, target.id, target.persona.name)
          }
        })

      /** Speaking to an agent INTERRUPTS it when busy (`mode: "restart"`); its reply is spoken when it settles. */
      const sendToAgent = (target: Agent, message: string, heardText: string) =>
        Effect.gen(function*() {
          const wasBusy = target.status === "working"
          const { runId } = yield* t3
            .sendMessage({ threadId: target.id, message, mode: "restart" })
            .pipe(Effect.mapError(hostError))
          return {
            speaker: "host" as const,
            agent: target,
            narration: sanitizeForSpeech(
              wasBusy ? `Interrupted ${target.persona.name} and passed that on.` : `Sent to ${target.persona.name}.`
            ),
            receipt: receipt(
              wasBusy ? "interrupted" : "sent",
              wasBusy
                ? `Interrupted & sent to ${target.persona.name} · ${target.title}`
                : `Sent to ${target.persona.name} · ${target.title}`,
              heardText,
              target.id,
              target.persona.name
            ),
            awaitReply: runId ? { threadId: target.id, runId } : undefined
          } satisfies HostRouteResult
        })

      const startThread = (title: string, heardText: string, spoken?: string) =>
        Effect.gen(function*() {
          const projects = yield* t3.listProjects().pipe(Effect.mapError(hostError))
          const hostProject = yield* Ref.get(hostProjectRef)
          const projectId = projects.find((p) => p.projectId !== hostProject)?.projectId ?? "default"
          const newId = yield* t3
            .launchThread({ projectId, title, message: heardText })
            .pipe(Effect.mapError(hostError))
          return {
            speaker: "host" as const,
            agent: null,
            narration: sanitizeForSpeech(spoken || `Started a new thread on ${title}.`),
            receipt: receipt("started", `Started · ${title}`, heardText, newId, "New thread")
          }
        })

      const executeDirective = (
        directive: HostDirective,
        heardText: string,
        agents: ReadonlyArray<Agent>
      ): Effect.Effect<HostRouteResult, SpeechError> =>
        Effect.gen(function*() {
          const target =
            (directive.agentId ? agents.find((a) => a.id === directive.agentId) : undefined) ??
            matchNamedAgent(heardText, agents) ??
            null
          const spoken = directive.spoken || undefined

          switch (directive.action) {
            case "approve":
              if (target?.pending?.kind === "approval") return yield* approve(target, "accept", heardText, spoken)
              if (target?.pending) return yield* answer(target, directive.message || heardText, heardText, spoken)
              break
            case "answer":
              if (target?.pending) return yield* answer(target, directive.message || heardText, heardText, spoken)
              break
            case "interrupt":
              if (target) return yield* interrupt(target, heardText, spoken)
              break
            case "start":
              return yield* startThread((directive.message || heardText).slice(0, 48), directive.message || heardText, spoken)
            case "route":
              if (target) return yield* sendToAgent(target, directive.message || heardText, heardText)
              break
            case "more":
              return yield* expandLastMore(target?.id ?? null, agents)
            case "host_reply":
              break
          }
          return {
            speaker: "host" as const,
            agent: target,
            narration: sanitizeForSpeech(
              spoken ??
                (target
                  ? `${target.persona.name} is ${target.status} on ${target.title}.`
                  : "Tell me which agent you want to talk to.")
            ),
            receipt: null
          }
        })

      const expandLastMore = (
        agentId: AgentId | null,
        agents: ReadonlyArray<Agent>
      ): Effect.Effect<HostRouteResult, SpeechError> =>
        Effect.gen(function*() {
          const resolvedId = agentId ?? (yield* Ref.get(lastSpokenAgentIdRef))
          const detailMap = yield* Ref.get(lastDetailRef)
          if (resolvedId) {
            const cached = detailMap.get(resolvedId)
            if (cached) {
              return {
                speaker: "agent",
                agent: cached.agent,
                narration: {
                  shortSpoken: cached.narration.fullSpoken,
                  fullSpoken: cached.narration.fullSpoken,
                  canExpandMore: false,
                  attachments: cached.narration.attachments
                },
                receipt: null
              }
            }
            const agent = agents.find((a) => a.id === resolvedId)
            if (agent) {
              const full = yield* summarizeAgent(agent)
              return {
                speaker: "agent",
                agent,
                narration: { ...full, shortSpoken: full.fullSpoken, canExpandMore: false },
                receipt: null
              }
            }
          }
          return {
            speaker: "host",
            agent: null,
            narration: sanitizeForSpeech("There isn't a recent agent update to expand yet."),
            receipt: null
          }
        })

      /** A focused agent never involves the Host: quick actions on it, else the words go straight to it. */
      const routeFocused = (focused: Agent, text: string) =>
        Effect.gen(function*() {
          const short = wordCount(text) <= 6
          if (focused.pending?.kind === "approval" && short) {
            if (DECLINE_RE.test(text)) return yield* approve(focused, "decline", text)
            if (APPROVE_RE.test(text)) return yield* approve(focused, "accept", text)
          }
          if (short && STOP_RE.test(text)) return yield* interrupt(focused, text)
          if (focused.pending?.kind === "user_input") return yield* answer(focused, text, text)
          return yield* sendToAgent(focused, text, text)
        })

      /** Deterministic routing used in demo mode and whenever the Host is slow or unavailable. */
      const routeDeterministic = (text: string, agents: ReadonlyArray<Agent>) =>
        Effect.gen(function*() {
          const named = matchNamedAgent(text, agents) ?? null
          if (APPROVE_RE.test(text) && !DECLINE_RE.test(text)) {
            const awaiting = (named?.pending?.kind === "approval" ? named : undefined) ??
              agents.find((a) => a.pending?.kind === "approval")
            if (awaiting) return yield* approve(awaiting, "accept", text)
          }
          if (named && STOP_RE.test(text) && wordCount(text) <= 6) return yield* interrupt(named, text)
          if (START_RE.test(text)) return yield* startThread(text.slice(0, 48), text)
          if (named?.pending?.kind === "user_input") return yield* answer(named, text, text)
          if (named) {
            if (STATUS_RE.test(text)) {
              const narration = yield* summarizeAgent(named)
              return { speaker: "agent" as const, agent: named, narration, receipt: null }
            }
            return yield* sendToAgent(named, text, text)
          }
          const waiting = agents.filter((a) => a.status === "waiting")
          const working = agents.filter((a) => a.status === "working")
          const summaryText =
            waiting.length > 0
              ? `${waiting.map((w) => w.persona.name).join(" and ")} ${waiting.length === 1 ? "is" : "are"} waiting on you. Want to hear ${waiting[0]!.persona.name} first?`
              : working.length > 0
              ? `${working.length} of your ${agents.length} agents are working. Name one to hear from it.`
              : `You have ${agents.length} agents, all quiet. Name one or tell me what to start.`
          return {
            speaker: "host" as const,
            agent: null,
            narration: sanitizeForSpeech(summaryText),
            receipt: null
          }
        })

      return {
        summarizeAgent,
        expandLastMore,
        hostProjectId: () => Ref.get(hostProjectRef),
        routeUtterance: ({ heardText, focusAgentId, agents }) =>
          Effect.gen(function*() {
            const text = heardText.trim()
            if (MORE_RE.test(text)) return yield* expandLastMore(focusAgentId, agents)

            const focused = focusAgentId ? agents.find((a) => a.id === focusAgentId) ?? null : null
            if (focused) return yield* routeFocused(focused, text)
            if (focusAgentId) {
              return {
                speaker: "host" as const,
                agent: null,
                narration: sanitizeForSpeech("I can't find that agent any more. Pick another one."),
                receipt: null
              }
            }

            if (options.demoMode) return yield* routeDeterministic(text, agents)

            const directive = yield* askHost(buildHostPrompt(text, agents)).pipe(
              Effect.timeout(options.hostTimeoutMs + 5_000),
              Effect.map((d) => ({ _tag: "Ok" as const, directive: d })),
              Effect.catch((e) =>
                Effect.logWarning(`[host] falling back to direct routing: ${String((e as { reason?: string }).reason ?? e)}`).pipe(
                  Effect.as({
                    _tag: "Failed" as const,
                    slow: !("reason" in (e as object)) || /timed out/i.test(String((e as { reason?: string }).reason))
                  })
                )
              )
            )
            if (directive._tag === "Ok" && directive.directive) {
              return yield* executeDirective(directive.directive, text, agents)
            }
            const fallback = yield* routeDeterministic(text, agents)
            const notice = directive._tag === "Failed"
              ? directive.slow
                ? "The Host was slow, so I handled that directly."
                : "The Host isn't reachable, so I handled that directly."
              : "The Host gave me nothing I could use, so I handled that directly."
            return { ...fallback, speaker: "host" as const, narration: withNotice(notice, fallback.narration) }
          }).pipe(Effect.withSpan("host.routeUtterance"))
      }
    })
  )
