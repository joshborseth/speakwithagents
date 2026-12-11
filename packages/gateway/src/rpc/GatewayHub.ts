import {
  ActionReceipt,
  type Agent,
  type AgentId,
  type AudioChunk,
  type GatewayEvent,
  HOST_PERSONA,
  type SessionId,
  SpeechError,
  type SttResult
} from "@swa/protocol"
import { type Cause, Context, Effect, Fiber, Layer, PubSub, Queue, Ref, Stream } from "effect"
import { selectAgentThreads, toAgentView } from "../agents/AgentView.ts"
import { PersonaRegistry } from "../agents/PersonaRegistry.ts"
import { GatewayConfig } from "../config/GatewayConfig.ts"
import { Stt } from "../speech/Stt.ts"
import { Tts } from "../speech/Tts.ts"
import { HOST_THREAD_TITLE, HostRouter, type HostRouteResult, sanitizeForSpeech } from "../t3/HostRouter.ts"
import { T3Client, type T3MilestoneEvent, type T3ThreadSummary } from "../t3/T3Client.ts"

interface MicSession {
  readonly sessionId: SessionId
  readonly focusAgentId: AgentId | null
  readonly handsFree: boolean
  readonly chunks: Array<Uint8Array>
  readonly sampleRate: number
  readonly results: Queue.Queue<SttResult, Cause.Done>
}

/** A message the user spoke to an agent; its reply is spoken when that run settles. */
interface AwaitedReply {
  readonly runId: string
  readonly sinceMs: number
}

const AWAIT_REPLY_MS = 30 * 60 * 1000

export class GatewayHub extends Context.Service<GatewayHub, {
  readonly events: Stream.Stream<GatewayEvent>
  readonly listAgents: (options?: {
    readonly include?: ReadonlyArray<AgentId>
  }) => Effect.Effect<ReadonlyArray<Agent>, SpeechError>
  readonly openMic: (args: {
    readonly sessionId: SessionId
    readonly focusAgentId: AgentId | null
    readonly handsFree: boolean
  }) => Effect.Effect<Stream.Stream<SttResult, SpeechError>, SpeechError>
  readonly pushAudio: (sessionId: SessionId, chunk: AudioChunk) => Effect.Effect<void, SpeechError>
  readonly closeMic: (sessionId: SessionId) => Effect.Effect<void, SpeechError>
  readonly handleSpokenText: (args: {
    readonly text: string
    readonly focusAgentId: AgentId | null
  }) => Effect.Effect<{ readonly accepted: boolean; readonly receipt: ActionReceipt | null }, SpeechError>
  readonly requestMore: (agentId: AgentId | null) => Effect.Effect<boolean, SpeechError>
  readonly hearWaiting: (agentId: AgentId) => Effect.Effect<boolean, SpeechError>
  readonly interruptActive: (args: {
    readonly agentId: AgentId | null
    readonly interruptThread: boolean
  }) => Effect.Effect<{ readonly interrupted: boolean; readonly receipt: ActionReceipt | null }>
  /** Applies one T3 milestone (exposed for tests; the hub also consumes `T3Client.milestones`). */
  readonly handleMilestone: (milestone: T3MilestoneEvent) => Effect.Effect<void>
}>()("swa/GatewayHub") {}

const concatUint8 = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.byteLength
  }
  return out
}

const PLACEHOLDER_SUMMARY = "Waiting for your input"

export const GatewayHubLive: Layer.Layer<
  GatewayHub,
  never,
  GatewayConfig | T3Client | HostRouter | PersonaRegistry | Stt | Tts
> = Layer.effect(
  GatewayHub,
  Effect.gen(function*() {
    const config = yield* GatewayConfig
    const t3 = yield* T3Client
    const host = yield* HostRouter
    const personas = yield* PersonaRegistry
    const stt = yield* Stt
    const tts = yield* Tts

    const scope = yield* Effect.scope
    const pubsub = yield* PubSub.unbounded<GatewayEvent>()
    const sessionsRef = yield* Ref.make<Map<string, MicSession>>(new Map())
    const activePlaybackRef = yield* Ref.make<Fiber.Fiber<void, SpeechError> | null>(null)
    const awaitingRef = yield* Ref.make<Map<string, AwaitedReply>>(new Map())
    const handsFreeRef = yield* Ref.make(false)
    /** Recently settled runs nobody was waiting on yet (runId -> outcome), for the fast-run race. */
    const settledRunsRef = yield* Ref.make<Map<string, { readonly outcome: string; readonly atMs: number }>>(new Map())

    const listAgents = (options?: {
      readonly include?: ReadonlyArray<AgentId>
    }): Effect.Effect<ReadonlyArray<Agent>, SpeechError> =>
      Effect.gen(function*() {
        const threads = yield* t3.listThreads()
        const missing = (options?.include ?? []).filter((id) => !threads.some((t) => t.threadId === id))
        const extra = yield* Effect.forEach(missing, (id) => t3.getThread(id).pipe(Effect.option))
        const forced = [
          ...threads.filter((t) => options?.include?.includes(t.threadId)),
          ...extra.flatMap((o) => (o._tag === "Some" ? [o.value] : []))
        ]
        const hostProjectId = yield* host.hostProjectId()
        const selected = selectAgentThreads({
          threads,
          include: forced,
          isHost: (t: T3ThreadSummary) =>
            t.title === HOST_THREAD_TITLE || (hostProjectId !== undefined && t.projectId === hostProjectId),
          nowMs: Date.now(),
          max: personas.poolSize
        })
        const assigned = yield* personas.assign(selected.map((t) => t.threadId))
        return selected.flatMap((t) => {
          const persona = assigned.get(t.threadId)
          return persona ? [toAgentView(t, config.environment, persona)] : []
        })
      }).pipe(Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason })))

    const stopActivePlayback = (): Effect.Effect<boolean> =>
      Effect.gen(function*() {
        const current = yield* Ref.getAndSet(activePlaybackRef, null)
        if (!current) return false
        yield* Fiber.interrupt(current)
        return true
      })

    const speakRouteResult = (result: HostRouteResult): Effect.Effect<void> =>
      Effect.gen(function*() {
        yield* stopActivePlayback()

        if (result.receipt) {
          yield* PubSub.publish(pubsub, { _tag: "ActionExecuted", receipt: result.receipt })
        }
        if (result.awaitReply) {
          const { threadId, runId } = result.awaitReply
          yield* Ref.update(awaitingRef, (m) => new Map(m).set(threadId, { runId, sinceMs: Date.now() }))
          // A very fast run can settle before we got here: replay it.
          const settled = (yield* Ref.get(settledRunsRef)).get(runId)
          if (settled) {
            yield* Effect.forkIn(
              handleMilestone({ _tag: "RunSettled", threadId, runId, outcome: settled.outcome }),
              scope
            )
          }
        }

        const persona = result.speaker === "agent" && result.agent ? result.agent.persona : HOST_PERSONA
        const utteranceId = crypto.randomUUID()
        const spokenText = result.narration.shortSpoken

        yield* PubSub.publish(pubsub, {
          _tag: "UtteranceStarted",
          utteranceId,
          speaker: result.speaker,
          agentId: result.agent?.id ?? null,
          agentName: persona.name,
          threadTitle: result.agent?.title ?? "Routes you to the right agent",
          environment: config.environment,
          colorHex: persona.colorHex,
          accentHex: persona.accentHex,
          movement: persona.movement,
          text: spokenText,
          canExpandMore: result.narration.canExpandMore,
          attachments: result.narration.attachments
        })

        const fiber = yield* tts
          .synthesize({
            voice: persona.kokoroVoice,
            lang: persona.lang,
            text: spokenText
          })
          .pipe(
            Stream.runForEach((chunk) =>
              PubSub.publish(pubsub, { _tag: "UtteranceAudio", utteranceId, chunk })
            ),
            Effect.tapError((e) => Effect.logWarning(`[tts] ${e.reason}`)),
            Effect.ensuring(
              PubSub.publish(pubsub, { _tag: "UtteranceEnded", utteranceId })
            ),
            Effect.forkIn(scope)
          )
        yield* Ref.set(activePlaybackRef, fiber)
      })

    const handleSpokenText = ({
      text,
      focusAgentId
    }: {
      readonly text: string
      readonly focusAgentId: AgentId | null
    }) =>
      Effect.gen(function*() {
        yield* stopActivePlayback()
        yield* PubSub.publish(pubsub, {
          _tag: "HostThinking",
          heardText: text,
          targetHint: focusAgentId
        })
        const agents = yield* listAgents(focusAgentId ? { include: [focusAgentId] } : undefined)
        const routed = yield* host.routeUtterance({
          heardText: text,
          focusAgentId,
          agents
        })
        yield* speakRouteResult(routed)
        const updatedAgents = yield* listAgents().pipe(Effect.orElseSucceed(() => agents))
        yield* PubSub.publish(pubsub, {
          _tag: "AgentsSnapshot",
          environment: config.environment,
          agents: updatedAgents
        })
        return { accepted: true, receipt: routed.receipt }
      }).pipe(Effect.withSpan("gateway.handleSpokenText"))

    /** Is the user expecting to hear this thread right now (spoke to it, or hands-free)? */
    const takeAwaited = (threadId: AgentId, runId: string | null) =>
      Effect.gen(function*() {
        const awaited = (yield* Ref.get(awaitingRef)).get(threadId)
        const fresh = awaited !== undefined && Date.now() - awaited.sinceMs < AWAIT_REPLY_MS
        // After a "restart" send the interrupted old run settles first; wait for ours.
        const matches = fresh && (runId === null || awaited.runId === "" || awaited.runId === runId)
        if (matches) yield* Ref.update(awaitingRef, (m) => {
          const next = new Map(m)
          next.delete(threadId)
          return next
        })
        return { awaited: fresh, matches }
      })

    const handleMilestone = (milestone: T3MilestoneEvent): Effect.Effect<void> =>
      Effect.gen(function*() {
        const awaitedBefore = (yield* Ref.get(awaitingRef)).has(milestone.threadId)
        const include = awaitedBefore || milestone._tag === "NeedsInput" ? [milestone.threadId] : []
        const agents = yield* listAgents({ include })
        const agent = agents.find((a) => a.id === milestone.threadId)
        if (!agent) return
        const handsFree = yield* Ref.get(handsFreeRef)

        if (milestone._tag === "RunSettled") {
          const { awaited, matches } = yield* takeAwaited(agent.id, milestone.runId)
          if (!matches) {
            yield* Ref.update(settledRunsRef, (m) => {
              const now = Date.now()
              const next = new Map([...m].filter(([, v]) => now - v.atMs < 120_000))
              return next.set(milestone.runId, { outcome: milestone.outcome, atMs: now })
            })
          }
          if (awaited && !matches) return // the interrupted earlier run of a restart
          const narration = yield* host
            .summarizeAgent(agent, milestone.runId)
            .pipe(Effect.orElseSucceed(() => null))
          yield* PubSub.publish(pubsub, {
            _tag: "AgentUpdated",
            agent,
            reason: "run_settled",
            ...(narration ? { spokenSummary: narration.shortSpoken } : {})
          })
          if (narration && (matches || handsFree)) {
            yield* speakRouteResult({ speaker: "agent", agent, narration, receipt: null })
          }
          return
        }

        if (milestone._tag === "NeedsInput") {
          const { matches } = yield* takeAwaited(agent.id, null)
          const summary = agent.pending?.summary
          const spokenPrompt = summary && summary !== PLACEHOLDER_SUMMARY
            ? `${agent.persona.name} asks: ${summary}`
            : milestone.kind === "approval"
            ? `${agent.persona.name} needs your approval on ${agent.title}.`
            : `${agent.persona.name} has a question on ${agent.title}.`
          yield* PubSub.publish(pubsub, { _tag: "AgentUpdated", agent, reason: "needs_input" })
          yield* PubSub.publish(pubsub, {
            _tag: "AgentWaiting",
            agent,
            chime: config.environment,
            spokenPrompt
          })
          if (matches || handsFree) {
            yield* speakRouteResult({
              speaker: "agent",
              agent,
              narration: sanitizeForSpeech(spokenPrompt),
              receipt: null
            })
          }
          return
        }

        yield* PubSub.publish(pubsub, { _tag: "AgentUpdated", agent, reason: "input_resolved" })
      }).pipe(
        Effect.catch((e) => Effect.logWarning(`[milestone] ${milestone._tag} ${milestone.threadId}: ${e.reason}`)),
        Effect.withSpan("gateway.milestone")
      )

    // Forward T3 live milestones into GatewayEvents (waiting chimes, banners, spoken replies).
    yield* Effect.forkScoped(
      t3.milestones.pipe(
        Stream.runForEach(handleMilestone),
        Effect.ignore
      )
    )

    return {
      events: Stream.fromPubSub(pubsub),
      listAgents,
      handleMilestone,

      openMic: ({ sessionId, focusAgentId, handsFree }) =>
        Effect.gen(function*() {
          // Barge-in: opening mic cuts any active playback immediately
          yield* stopActivePlayback()
          yield* Ref.set(handsFreeRef, handsFree)
          const results = yield* Queue.unbounded<SttResult, Cause.Done>()
          const session: MicSession = {
            sessionId,
            focusAgentId,
            handsFree,
            chunks: [],
            sampleRate: 16_000,
            results
          }
          yield* Ref.update(sessionsRef, (m) => new Map(m).set(sessionId, session))
          return Stream.fromQueue(results)
        }),

      pushAudio: (sessionId, chunk) =>
        Effect.gen(function*() {
          const sessions = yield* Ref.get(sessionsRef)
          const session = sessions.get(sessionId)
          if (!session) {
            return yield* Effect.fail(
              new SpeechError({ stage: "stt", reason: `Unknown mic session ${sessionId}` })
            )
          }
          session.chunks.push(chunk.pcm16)
        }),

      closeMic: (sessionId) =>
        Effect.gen(function*() {
          const sessions = yield* Ref.get(sessionsRef)
          const session = sessions.get(sessionId)
          if (!session) return
          yield* Ref.update(sessionsRef, (m) => {
            const next = new Map(m)
            next.delete(sessionId)
            return next
          })
          const pcm = concatUint8(session.chunks)
          const sttResult = yield* stt.transcribePcm16(pcm, session.sampleRate)
          yield* Queue.offer(session.results, sttResult)
          yield* Queue.end(session.results)
          if (sttResult.text.length > 0) {
            yield* handleSpokenText({
              text: sttResult.text,
              focusAgentId: session.focusAgentId
            })
          }
        }).pipe(Effect.withSpan("gateway.closeMic")),

      handleSpokenText,

      requestMore: (agentId) =>
        Effect.gen(function*() {
          const agents = yield* listAgents(agentId ? { include: [agentId] } : undefined)
          const expanded = yield* host.expandLastMore(agentId, agents)
          yield* speakRouteResult(expanded)
          return true
        }).pipe(Effect.withSpan("gateway.requestMore")),

      hearWaiting: (agentId) =>
        Effect.gen(function*() {
          const agents = yield* listAgents({ include: [agentId] })
          const agent = agents.find((a) => a.id === agentId)
          if (!agent) {
            return yield* Effect.fail(new SpeechError({ stage: "host", reason: `Agent ${agentId} not found` }))
          }
          const narration = yield* host.summarizeAgent(agent)
          yield* speakRouteResult({
            speaker: "agent",
            agent,
            narration,
            receipt: null
          })
          return true
        }).pipe(Effect.withSpan("gateway.hearWaiting")),

      interruptActive: ({ agentId, interruptThread }) =>
        Effect.gen(function*() {
          const stoppedAudio = yield* stopActivePlayback()
          let receipt: ActionReceipt | null = null
          if (interruptThread && agentId) {
            const agents = yield* listAgents({ include: [agentId] }).pipe(
              Effect.orElseSucceed(() => [] as ReadonlyArray<Agent>)
            )
            const agent = agents.find((a) => a.id === agentId)
            yield* t3.interruptThread(agentId, "Voice barge-in interrupt").pipe(Effect.ignore)
            if (agent) {
              receipt = new ActionReceipt({
                id: crypto.randomUUID(),
                kind: "interrupted",
                summary: `Interrupted ${agent.persona.name} · ${agent.title}`,
                heardText: "(barge-in)",
                agentId: agent.id,
                agentName: agent.persona.name,
                environment: config.environment,
                timestampMs: Date.now()
              })
              yield* PubSub.publish(pubsub, { _tag: "ActionExecuted", receipt })
            }
          }
          return { interrupted: stoppedAudio || receipt !== null, receipt }
        })
    }
  })
)
