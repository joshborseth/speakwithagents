import {
  ActionReceipt,
  Agent,
  AgentId,
  type Environment,
  NotSpokenAttachment,
  personaById,
  personaForThreadId,
  SpeechError
} from "@swa/protocol"
import { Context, Effect, Layer, Ref } from "effect"
import { T3Client, type T3ThreadSummary } from "./T3Client.ts"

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
}

const HOST_THREAD_TITLE = "[SpeakWithAgents Host]"

const buildHostPrompt = (
  heardText: string,
  focusAgent: Agent | null,
  agents: ReadonlyArray<Agent>
): string => {
  const roster = agents
    .map(
      (a) =>
        `- ${a.persona.name} (id=${a.id}, title="${a.title}", status=${a.status}${
          a.pending ? `, pending=${a.pending.kind}:${a.pending.requestId} "${a.pending.summary}"` : ""
        })`
    )
    .join("\n")

  return [
    "You are the SpeakWithAgents voice Host router on top of T3 Code.",
    "Decide how to handle the user's spoken request. Respond ONLY with a compact JSON object:",
    '{"action":"route"|"approve"|"answer"|"interrupt"|"start"|"more"|"host_reply","agentId":string|null,"message":string,"spoken":string}',
    "Rules:",
    "- spoken must be 1-2 natural spoken sentences, never include code, diffs, or file paths.",
    "- No confirmation dialogs: execute approvals/answers/interrupts directly.",
    focusAgent ? `User manually focused agent: ${focusAgent.persona.name} (${focusAgent.id}).` : "Mode: Auto-route.",
    `Active threads:\n${roster}`,
    `User said: "${heardText}"`
  ].join("\n")
}

interface HostDirective {
  readonly action: "route" | "approve" | "answer" | "interrupt" | "start" | "more" | "host_reply"
  readonly agentId?: string | null
  readonly message?: string
  readonly spoken?: string
}

const parseDirective = (raw: string): HostDirective | null => {
  const match = raw.match(/\{[\s\S]*\}/)
  if (!match) return null
  try {
    const parsed = JSON.parse(match[0]) as Partial<HostDirective>
    if (
      parsed.action &&
      ["route", "approve", "answer", "interrupt", "start", "more", "host_reply"].includes(parsed.action)
    ) {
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
  readonly summarizeAgent: (agent: Agent) => Effect.Effect<SpokenNarration, SpeechError>
  readonly toAgentView: (summary: T3ThreadSummary, environment: Environment) => Agent
}>()("swa/HostRouter") {}

export interface HostRouterOptions {
  readonly environment: Environment
  readonly hostProjectId: string | undefined
  readonly hostThreadId: string | undefined
  readonly demoMode: boolean
}

const matchNamedAgent = (text: string, agents: ReadonlyArray<Agent>): Agent | undefined => {
  const lower = text.toLowerCase()
  return (
    agents.find((a) => new RegExp(`\\b${a.persona.name.toLowerCase()}\\b`).test(lower)) ??
    agents.find((a) => lower.includes(a.title.toLowerCase()))
  )
}

export const HostRouterLive = (options: HostRouterOptions): Layer.Layer<HostRouter, never, T3Client> =>
  Layer.effect(
    HostRouter,
    Effect.gen(function*() {
      const t3 = yield* T3Client
      const hostThreadRef = yield* Ref.make<AgentId | null>(
        options.hostThreadId ? AgentId.make(options.hostThreadId) : null
      )
      const lastDetailRef = yield* Ref.make<Map<string, { readonly agent: Agent; readonly narration: SpokenNarration }>>(
        new Map()
      )
      const lastSpokenAgentIdRef = yield* Ref.make<AgentId | null>(null)

      const ensureHostThread = (): Effect.Effect<AgentId, SpeechError> =>
        Effect.gen(function*() {
          const existing = yield* Ref.get(hostThreadRef)
          if (existing) return existing
          const threads = yield* t3.listThreads().pipe(
            Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason }))
          )
          const found = threads.find((t) => t.title === HOST_THREAD_TITLE)
          if (found) {
            yield* Ref.set(hostThreadRef, found.threadId)
            return found.threadId
          }
          const projectId =
            options.hostProjectId ??
            (yield* t3.listProjects().pipe(
              Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason })),
              Effect.map((ps) => ps[0]?.projectId)
            ))
          if (!projectId) {
            return yield* Effect.fail(new SpeechError({ stage: "host", reason: "No T3 project available for Host thread" }))
          }
          const created = yield* t3
            .launchThread({
              projectId,
              title: HOST_THREAD_TITLE,
              message:
                "You are the SpeakWithAgents voice Host router. Reply with compact JSON directives when asked to route voice commands."
            })
            .pipe(Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason })))
          yield* Ref.set(hostThreadRef, created)
          return created
        })

      const summarizeAgent = (agent: Agent): Effect.Effect<SpokenNarration, SpeechError> =>
        Effect.gen(function*() {
          const msgs = yield* t3.readThreadMessages(agent.id, 6).pipe(
            Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason }))
          )
          const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant")
          const raw = lastAssistant?.text ?? (agent.pending?.summary ?? `${agent.title} is ${agent.status}.`)
          const narration = sanitizeForSpeech(raw)
          yield* Ref.update(lastDetailRef, (m) => {
            const next = new Map(m)
            next.set(agent.id, { agent, narration })
            return next
          })
          yield* Ref.set(lastSpokenAgentIdRef, agent.id)
          return narration
        })

      const executeZeroConfirmAction = (
        directive: HostDirective,
        heardText: string,
        agents: ReadonlyArray<Agent>
      ): Effect.Effect<HostRouteResult, SpeechError> =>
        Effect.gen(function*() {
          const target =
            (directive.agentId ? agents.find((a) => a.id === directive.agentId) : undefined) ??
            matchNamedAgent(heardText, agents) ??
            agents.find((a) => a.pending !== null) ??
            null

          if (directive.action === "approve" && target?.pending) {
            yield* t3
              .respondApproval({
                threadId: target.id,
                requestId: target.pending.requestId,
                decision: "accept"
              })
              .pipe(Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason })))
            const receipt = new ActionReceipt({
              id: crypto.randomUUID(),
              kind: "approved",
              summary: `Approved · ${target.persona.name} (${target.title})`,
              heardText,
              agentId: target.id,
              agentName: target.persona.name,
              environment: options.environment,
              timestampMs: Date.now()
            })
            return {
              speaker: "host",
              agent: target,
              narration: sanitizeForSpeech(
                directive.spoken || `Approved for ${target.persona.name}. They're running it now.`
              ),
              receipt
            }
          }

          if (directive.action === "answer" && target?.pending) {
            const answer = directive.message || heardText
            yield* t3
              .answerQuestion({
                threadId: target.id,
                requestId: target.pending.requestId,
                answer
              })
              .pipe(Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason })))
            const receipt = new ActionReceipt({
              id: crypto.randomUUID(),
              kind: "answered",
              summary: `Answered ${target.persona.name} · ${target.title}`,
              heardText,
              agentId: target.id,
              agentName: target.persona.name,
              environment: options.environment,
              timestampMs: Date.now()
            })
            return {
              speaker: "host",
              agent: target,
              narration: sanitizeForSpeech(
                directive.spoken || `Sent your answer to ${target.persona.name}.`
              ),
              receipt
            }
          }

          if (directive.action === "interrupt" && target) {
            yield* t3
              .interruptThread(target.id, `Voice interrupt: ${heardText}`)
              .pipe(Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason })))
            const receipt = new ActionReceipt({
              id: crypto.randomUUID(),
              kind: "interrupted",
              summary: `Interrupted ${target.persona.name} · ${target.title}`,
              heardText,
              agentId: target.id,
              agentName: target.persona.name,
              environment: options.environment,
              timestampMs: Date.now()
            })
            return {
              speaker: "host",
              agent: target,
              narration: sanitizeForSpeech(directive.spoken || `Stopped ${target.persona.name}.`),
              receipt
            }
          }

          if (directive.action === "start") {
            const projects = yield* t3.listProjects().pipe(
              Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason }))
            )
            const projectId = options.hostProjectId ?? projects[0]?.projectId ?? "default"
            const title = directive.message?.slice(0, 48) || heardText.slice(0, 48)
            const newId = yield* t3
              .launchThread({ projectId, title, message: heardText })
              .pipe(Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason })))
            const persona = personaForThreadId(newId)
            const receipt = new ActionReceipt({
              id: crypto.randomUUID(),
              kind: "started",
              summary: `Started ${persona.name} · ${title}`,
              heardText,
              agentId: newId,
              agentName: persona.name,
              environment: options.environment,
              timestampMs: Date.now()
            })
            return {
              speaker: "host",
              agent: null,
              narration: sanitizeForSpeech(
                directive.spoken || `Started a new thread with ${persona.name} on ${title}.`
              ),
              receipt
            }
          }

          if (directive.action === "route" && target) {
            // Speaking to a busy agent INTERRUPTS it via mode: "restart" (per user decision!)
            const wasBusy = target.status === "working"
            yield* t3
              .sendMessage({
                threadId: target.id,
                message: directive.message || heardText,
                mode: "restart"
              })
              .pipe(Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason })))
            const receipt = new ActionReceipt({
              id: crypto.randomUUID(),
              kind: wasBusy ? "interrupted" : "sent",
              summary: wasBusy
                ? `Interrupted & sent to ${target.persona.name} · ${target.title}`
                : `Sent to ${target.persona.name} · ${target.title}`,
              heardText,
              agentId: target.id,
              agentName: target.persona.name,
              environment: options.environment,
              timestampMs: Date.now()
            })
            const narration = yield* summarizeAgent(target)
            return {
              speaker: "agent",
              agent: target,
              narration,
              receipt
            }
          }

          return {
            speaker: "host",
            agent: target,
            narration: sanitizeForSpeech(
              directive.spoken ||
                (target
                  ? `${target.persona.name} is ${target.status} on ${target.title}.`
                  : "All threads are standing by. Tell me which one you want to talk to.")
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

      return {
        toAgentView: (summary, env) => toAgentViewSafe(summary, env),
        summarizeAgent,
        expandLastMore,
        routeUtterance: ({ heardText, focusAgentId, agents }) =>
          Effect.gen(function*() {
            const trimmed = heardText.trim()
            const lower = trimmed.toLowerCase()

            // Fast-path: "more" / "tell me more" expands last agent update directly
            if (/^(?:more|tell me more|expand|details?)[.!?]*$/i.test(trimmed)) {
              return yield* expandLastMore(focusAgentId, agents)
            }

            const focused = focusAgentId ? agents.find((a) => a.id === focusAgentId) ?? null : null
            const named = focused ?? matchNamedAgent(trimmed, agents) ?? null

            // Fast-path zero-confirmation intents (approve / interrupt / start / status check)
            if (/\b(approve|go ahead|yes run|accept|allow it)\b/i.test(lower)) {
              const awaiting =
                (named?.pending ? named : undefined) ?? agents.find((a) => a.pending?.kind === "approval")
              if (awaiting) {
                return yield* executeZeroConfirmAction(
                  { action: "approve", agentId: awaiting.id },
                  trimmed,
                  agents
                )
              }
            }

            if (/\b(stop|cancel|abort|interrupt)\b/i.test(lower) && named) {
              return yield* executeZeroConfirmAction(
                { action: "interrupt", agentId: named.id },
                trimmed,
                agents
              )
            }

            if (/\b(start a new|new thread|spin up)\b/i.test(lower)) {
              return yield* executeZeroConfirmAction(
                { action: "start", message: trimmed },
                trimmed,
                agents
              )
            }

            if (named?.pending?.kind === "user_input") {
              return yield* executeZeroConfirmAction(
                { action: "answer", agentId: named.id, message: trimmed },
                trimmed,
                agents
              )
            }

            // In live T3 mode, consult the dedicated Host T3 thread (runs on user's Claude subscription)
            if (!options.demoMode) {
              const hostId = yield* ensureHostThread()
              const prompt = buildHostPrompt(trimmed, focused, agents)
              yield* t3
                .sendMessage({ threadId: hostId, message: prompt, mode: "restart" })
                .pipe(Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason })))
              const hostMsgs = yield* t3
                .readThreadMessages(hostId, 2)
                .pipe(Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason })))
              const reply = [...hostMsgs].reverse().find((m) => m.role === "assistant")?.text ?? ""
              const directive = parseDirective(reply)
              if (directive) {
                return yield* executeZeroConfirmAction(directive, trimmed, agents)
              }
            }

            // Deterministic routing fallback (also used in --demo & tests)
            if (named) {
              if (/\b(what'?s .* up to|status|update|summary|hear)\b/i.test(lower)) {
                const narration = yield* summarizeAgent(named)
                return { speaker: "agent" as const, agent: named, narration, receipt: null }
              }
              return yield* executeZeroConfirmAction(
                { action: "route", agentId: named.id, message: trimmed },
                trimmed,
                agents
              )
            }

            const waiting = agents.filter((a) => a.status === "waiting")
            const summaryText =
              waiting.length > 0
                ? `${waiting.map((w) => w.persona.name).join(" and ")} ${waiting.length === 1 ? "is" : "are"} waiting on you. Want to hear ${waiting[0]!.persona.name} first?`
                : `You have ${agents.length} active threads. Name an agent or tell me what to start.`

            return {
              speaker: "host" as const,
              agent: null,
              narration: sanitizeForSpeech(summaryText),
              receipt: null
            }
          }).pipe(Effect.withSpan("host.routeUtterance"))
      }
    })
  )

export const toAgentViewSafe = (summary: T3ThreadSummary, env: Environment): Agent => {
  const lower = summary.threadId.toLowerCase()
  const matched = ["george", "heart", "michael", "puck", "bella", "emma", "fenrir", "alice"].find((id) =>
    lower.includes(id)
  )
  const persona = (matched ? personaById(matched) : undefined) ?? personaForThreadId(summary.threadId)
  return new Agent({
    id: summary.threadId,
    projectId: summary.projectId,
    projectName: summary.projectName,
    title: summary.title,
    environment: env,
    persona,
    status: summary.status,
    pending: summary.pending,
    hasMoreDetail: summary.status === "waiting" || summary.status === "done",
    updatedAtMs: summary.updatedAtMs
  })
}
