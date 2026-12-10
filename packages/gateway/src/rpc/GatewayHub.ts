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
import { GatewayConfig } from "../config/GatewayConfig.ts"
import { Stt } from "../speech/Stt.ts"
import { Tts } from "../speech/Tts.ts"
import { HostRouter, type HostRouteResult } from "../t3/HostRouter.ts"
import { T3Client } from "../t3/T3Client.ts"

interface MicSession {
  readonly sessionId: SessionId
  readonly focusAgentId: AgentId | null
  readonly handsFree: boolean
  readonly chunks: Array<Uint8Array>
  readonly sampleRate: number
  readonly results: Queue.Queue<SttResult, Cause.Done>
}

export class GatewayHub extends Context.Service<GatewayHub, {
  readonly events: Stream.Stream<GatewayEvent>
  readonly listAgents: () => Effect.Effect<ReadonlyArray<Agent>, SpeechError>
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

export const GatewayHubLive: Layer.Layer<
  GatewayHub,
  never,
  GatewayConfig | T3Client | HostRouter | Stt | Tts
> = Layer.effect(
  GatewayHub,
  Effect.gen(function*() {
    const config = yield* GatewayConfig
    const t3 = yield* T3Client
    const host = yield* HostRouter
    const stt = yield* Stt
    const tts = yield* Tts

    const scope = yield* Effect.scope
    const pubsub = yield* PubSub.unbounded<GatewayEvent>()
    const sessionsRef = yield* Ref.make<Map<string, MicSession>>(new Map())
    const activePlaybackRef = yield* Ref.make<Fiber.Fiber<void, SpeechError> | null>(null)

    const listAgents = (): Effect.Effect<ReadonlyArray<Agent>, SpeechError> =>
      t3.listThreads().pipe(
        Effect.map((threads) => threads.map((t) => host.toAgentView(t, config.environment))),
        Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason }))
      )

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
        const agents = yield* listAgents()
        const routed = yield* host.routeUtterance({
          heardText: text,
          focusAgentId,
          agents
        })
        yield* speakRouteResult(routed)
        const updatedAgents = yield* listAgents()
        yield* PubSub.publish(pubsub, {
          _tag: "AgentsSnapshot",
          environment: config.environment,
          agents: updatedAgents
        })
        return { accepted: true, receipt: routed.receipt }
      }).pipe(Effect.withSpan("gateway.handleSpokenText"))

    // Forward T3 live milestones into GatewayEvents (waiting chimes + banners!)
    yield* Effect.forkScoped(
      t3.milestones.pipe(
        Stream.runForEach((milestone) =>
          Effect.gen(function*() {
            const agents = yield* listAgents().pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<Agent>))
            const agent = agents.find((a) => a.id === milestone.threadId)
            if (!agent) return
            yield* PubSub.publish(pubsub, { _tag: "AgentUpdated", agent })
            if (milestone._tag === "NeedsInput") {
              yield* PubSub.publish(pubsub, {
                _tag: "AgentWaiting",
                agent,
                chime: config.environment,
                spokenPrompt: `${agent.persona.name} has a question on ${agent.title}.`
              })
            }
          })
        ),
        Effect.ignore
      )
    )

    return {
      events: Stream.fromPubSub(pubsub),
      listAgents,

      openMic: ({ sessionId, focusAgentId, handsFree }) =>
        Effect.gen(function*() {
          // Barge-in: opening mic cuts any active playback immediately
          yield* stopActivePlayback()
          const results = yield* Queue.unbounded<SttResult, Cause.Done>()
          const session: MicSession = {
            sessionId,
            focusAgentId,
            handsFree,
            chunks: [],
            sampleRate: 16_000,
            results
          }
          yield* Ref.update(sessionsRef, (m) => {
            const next = new Map(m)
            next.set(sessionId, session)
            return next
          })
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
          const agents = yield* listAgents()
          const expanded = yield* host.expandLastMore(agentId, agents)
          yield* speakRouteResult(expanded)
          return true
        }).pipe(Effect.withSpan("gateway.requestMore")),

      hearWaiting: (agentId) =>
        Effect.gen(function*() {
          const agents = yield* listAgents()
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
            const agents = yield* listAgents().pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<Agent>))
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
