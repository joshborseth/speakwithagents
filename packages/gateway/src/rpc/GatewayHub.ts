import {
  ActionReceipt,
  Agent,
  type AgentId,
  AgentNotFound,
  type AudioChunk,
  type GatewayEvent,
  GatewayUnavailable,
  HOST_PERSONA,
  type SessionId,
  SpeechError,
  SttResult
} from "@swa/protocol"
import {
  Cause,
  Chunk,
  Clock,
  Context,
  Effect,
  FiberHandle,
  HashMap,
  Layer,
  Option,
  PubSub,
  Queue,
  Ref,
  Stream
} from "effect"
import { selectAgentThreads, toAgentView } from "../agents/AgentView.ts"
import { PersonaRegistry } from "../agents/PersonaRegistry.ts"
import { type PendingDelivery } from "../cluster/AgentThread.ts"
import { TurnDeliveries } from "../cluster/TurnDeliveries.ts"
import { GatewayConfig } from "../config/GatewayConfig.ts"
import { type SpeechEntry, SpeechJournal } from "../eventlog/SpeechJournal.ts"
import { Stt } from "../speech/Stt.ts"
import { Tts } from "../speech/Tts.ts"
import {
  HOST_THREAD_TITLE,
  HostRouter,
  type HostRouteResult,
  sanitizeForSpeech,
  type SpokenNarration
} from "../t3/HostRouter.ts"
import { T3Client, type T3MilestoneEvent, type T3ThreadSummary } from "../t3/T3Client.ts"
import { nextId } from "./Ids.ts"

interface MicSession {
  readonly sessionId: SessionId
  readonly focusAgentId: AgentId | null
  readonly chunks: Chunk.Chunk<Uint8Array>
  readonly byteLength: number
  readonly sampleRate: number
  readonly results: Queue.Queue<SttResult, SpeechError | Cause.Done>
  /** The voice epoch this capture started; its reply is not spoken after a later barge-in. */
  readonly epoch: number
}

/** A message the user spoke to an agent; its reply is spoken when that run settles. */
interface AwaitedReply {
  readonly runId: string
  readonly sinceMs: number
}

const AWAIT_REPLY_MS = 30 * 60 * 1000
/** How long a run that settled before we started awaiting it is remembered (the fast-run race). */
const SETTLED_RUN_MEMORY_MS = 120_000
/** Recently closed mic sessions, so a late `PushAudio` is dropped instead of failing. */
const CLOSED_SESSION_MEMORY = 32
/** Below this much audio (50 ms at 16 kHz) there is nothing to transcribe. */
const MIN_PCM_BYTES = 1_600
/** `OpenMic` from apps that do not send a `clientId`. */
const LEGACY_CLIENT = "(open-mic)"
const HOST_TITLE = "Routes you to the right agent"
const PLACEHOLDER_SUMMARY = "Waiting for your input"

type Utterance = HostRouteResult
type SpokenTextResult = { readonly accepted: boolean; readonly receipt: ActionReceipt | null }

export class GatewayHub extends Context.Service<GatewayHub, {
  /** Every live event (no initial snapshot). */
  readonly events: Stream.Stream<GatewayEvent>
  /** One client's live feed: an `AgentsSnapshot` first, then every event; tracks the client. */
  readonly subscribe: (clientId: string) => Stream.Stream<GatewayEvent, GatewayUnavailable>
  readonly listAgents: (options?: {
    readonly include?: ReadonlyArray<AgentId>
  }) => Effect.Effect<ReadonlyArray<Agent>, SpeechError>
  /** `listAgents` plus each agent's unheard pending delivery (`Agent.unheardSummary`). */
  readonly snapshotAgents: () => Effect.Effect<ReadonlyArray<Agent>, SpeechError>
  readonly openMic: (args: {
    readonly sessionId: SessionId
    readonly focusAgentId: AgentId | null
    readonly handsFree: boolean
    readonly clientId?: string | undefined
  }) => Effect.Effect<Stream.Stream<SttResult, SpeechError>, SpeechError>
  readonly pushAudio: (sessionId: SessionId, chunk: AudioChunk) => Effect.Effect<void, SpeechError>
  readonly closeMic: (sessionId: SessionId) => Effect.Effect<void, SpeechError>
  readonly handleSpokenText: (args: {
    readonly text: string
    readonly focusAgentId: AgentId | null
    readonly source?: "voice" | "typed" | undefined
  }) => Effect.Effect<SpokenTextResult, SpeechError>
  readonly requestMore: (agentId: AgentId | null) => Effect.Effect<boolean, SpeechError>
  readonly hearWaiting: (agentId: AgentId) => Effect.Effect<boolean, SpeechError>
  readonly interruptActive: (args: {
    readonly agentId: AgentId | null
    readonly interruptThread: boolean
  }) => Effect.Effect<{ readonly interrupted: boolean; readonly receipt: ActionReceipt | null }>
  readonly respondPending: (args: {
    readonly agentId: AgentId
    readonly requestId: string
    readonly kind: "approval" | "user_input"
    readonly decision: "accept" | "decline"
    readonly answer: string | null
    readonly heardText: string
  }) => Effect.Effect<ActionReceipt, AgentNotFound | GatewayUnavailable>
  /** Sets one client's hands-free state; returns the effective (any client) state. */
  readonly setHandsFree: (clientId: string, enabled: boolean) => Effect.Effect<boolean>
  /** Applies one T3 milestone (exposed for tests; the hub also consumes `T3Client.milestones`). */
  readonly handleMilestone: (milestone: T3MilestoneEvent) => Effect.Effect<void>
}>()("swa/GatewayHub") {}

const concatChunks = (parts: Chunk.Chunk<Uint8Array>, total: number): Uint8Array => {
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.byteLength
  }
  return out
}

const withUnheard = (agent: Agent, spokenText: string) => new Agent({ ...agent, unheardSummary: spokenText })

export const GatewayHubLive: Layer.Layer<
  GatewayHub,
  never,
  GatewayConfig | T3Client | HostRouter | PersonaRegistry | Stt | Tts | TurnDeliveries | SpeechJournal
> = Layer.effect(
  GatewayHub,
  Effect.gen(function*() {
    const config = yield* GatewayConfig
    const t3 = yield* T3Client
    const host = yield* HostRouter
    const personas = yield* PersonaRegistry
    const stt = yield* Stt
    const tts = yield* Tts
    const deliveries = yield* TurnDeliveries
    const journal = yield* SpeechJournal

    const scope = yield* Effect.scope
    const pubsub = yield* PubSub.unbounded<GatewayEvent>()
    /** The utterance being spoken; replacing or clearing it interrupts the previous one. */
    const playback = yield* FiberHandle.make<void, never>()
    /** Bumped on every barge-in; a reply computed before the latest barge-in is not spoken. */
    const voiceEpochRef = yield* Ref.make(0)
    const sessionsRef = yield* Ref.make(HashMap.empty<SessionId, MicSession>())
    const closedSessionsRef = yield* Ref.make<ReadonlyArray<SessionId>>([])
    const awaitingRef = yield* Ref.make(HashMap.empty<AgentId, AwaitedReply>())
    /** Runs that settled while nobody awaited them yet (runId -> outcome), for the fast-run race. */
    const settledRunsRef = yield* Ref.make(HashMap.empty<string, { readonly outcome: string; readonly atMs: number }>())
    /** Hands-free per client; agent updates are spoken immediately while any value is true. */
    const handsFreeRef = yield* Ref.make(HashMap.empty<string, boolean>())
    /** Open `SubscribeEvents` streams per client id. */
    const subscribersRef = yield* Ref.make(HashMap.empty<string, number>())

    const now = Clock.currentTimeMillis
    const publish = (event: GatewayEvent) => PubSub.publish(pubsub, event)
    /** Journal writes never delay the voice path; failures are logged by the journal. */
    const recordLater = (entry: SpeechEntry) => Effect.asVoid(Effect.forkIn(journal.record(entry), scope))
    /** Durable bookkeeping off the hot path, failures logged. */
    const background = <E extends { readonly _tag: string }>(label: string, effect: Effect.Effect<void, E>) =>
      Effect.asVoid(
        Effect.forkIn(
          effect.pipe(Effect.catch((e) => Effect.logWarning(`[hub] ${label} failed: ${"reason" in e ? String(e.reason) : e._tag}`))),
          scope
        )
      )

    const isHandsFree = Ref.get(handsFreeRef).pipe(Effect.map(HashMap.some((on) => on)))

    const setHandsFree = (clientId: string, enabled: boolean) =>
      Ref.updateAndGet(handsFreeRef, HashMap.set(clientId, enabled)).pipe(
        Effect.map(HashMap.some((on) => on)),
        Effect.tap((effective) => Effect.logInfo(`[hub] hands-free ${enabled ? "on" : "off"} for a client (effective: ${effective})`))
      )

    const listAgents = (options?: {
      readonly include?: ReadonlyArray<AgentId>
    }): Effect.Effect<ReadonlyArray<Agent>, SpeechError> =>
      Effect.gen(function*() {
        const threads = yield* t3.listThreads()
        const missing = (options?.include ?? []).filter((id) => !threads.some((t) => t.threadId === id))
        const extra = yield* Effect.forEach(missing, (id) => t3.getThread(id).pipe(Effect.option))
        const forced = [
          ...threads.filter((t) => options?.include?.includes(t.threadId)),
          ...extra.flatMap((o) => (Option.isSome(o) ? [o.value] : []))
        ]
        const hostProjectId = yield* host.hostProjectId()
        const selected = selectAgentThreads({
          threads,
          include: forced,
          isHost: (t: T3ThreadSummary) =>
            t.title === HOST_THREAD_TITLE || (hostProjectId !== undefined && t.projectId === hostProjectId),
          nowMs: yield* now,
          max: personas.poolSize
        })
        const assigned = yield* personas.assign(selected.map((t) => t.threadId))
        return selected.flatMap((t) => {
          const persona = assigned.get(t.threadId)
          return persona ? [toAgentView(t, config.environment, persona)] : []
        })
      }).pipe(Effect.mapError((e) => new SpeechError({ stage: "host", reason: e.reason })))

    const snapshotAgents = Effect.fn("GatewayHub.snapshotAgents")(function*() {
      const agents = yield* listAgents()
      return yield* Effect.forEach(
        agents,
        (agent) =>
          deliveries.pending(agent.id).pipe(
            Effect.map((pending) => (pending ? withUnheard(agent, pending.spokenText) : agent)),
            Effect.catch((e) =>
              Effect.logWarning(`[hub] pending delivery lookup failed for ${agent.id}: ${e.reason}`).pipe(Effect.as(agent))
            )
          ),
        { concurrency: 8 }
      )
    })

    /** Stops whatever is being spoken right now; true if something was. */
    const stopPlayback = Effect.gen(function*() {
      const playing = Option.isSome(yield* FiberHandle.get(playback))
      yield* FiberHandle.clear(playback)
      return playing
    })

    /** Barge-in: stop playback and start a new voice epoch; returns that epoch. */
    const bargeIn = Effect.andThen(stopPlayback, Ref.updateAndGet(voiceEpochRef, (n) => n + 1))

    const publishReceipt = (receipt: ActionReceipt) =>
      publish({ _tag: "ActionExecuted", receipt }).pipe(
        Effect.andThen(recordLater({ event: "ActionExecuted", payload: { receipt } }))
      )

    /**
     * Speaks one utterance, replacing anything being spoken. `UtteranceStarted` and the TTS
     * stream run inside the playback fiber, so an interrupt (barge-in) can never leave a
     * started utterance without its `UtteranceEnded`.
     */
    const speak = Effect.fn("GatewayHub.speak")(function*(utterance: Utterance) {
      const persona = utterance.speaker === "agent" && utterance.agent ? utterance.agent.persona : HOST_PERSONA
      const utteranceId = yield* nextId
      const at = yield* now
      const { narration } = utterance
      const agent = utterance.speaker === "agent" ? utterance.agent : null
      const threadTitle = utterance.agent?.title ?? HOST_TITLE
      yield* Effect.annotateCurrentSpan({ utteranceId, speaker: utterance.speaker, voice: persona.kokoroVoice })

      const started: GatewayEvent = {
        _tag: "UtteranceStarted",
        utteranceId,
        speaker: utterance.speaker,
        agentId: utterance.agent?.id ?? null,
        agentName: persona.name,
        threadTitle,
        environment: config.environment,
        colorHex: persona.colorHex,
        accentHex: persona.accentHex,
        movement: persona.movement,
        text: narration.shortSpoken,
        canExpandMore: narration.canExpandMore,
        attachments: narration.attachments
      }

      const audio = tts.synthesize({ voice: persona.kokoroVoice, lang: persona.lang, text: narration.shortSpoken }).pipe(
        Stream.tap((chunk) =>
          chunk.seq === 0
            ? Effect.flatMap(now, (t) => Effect.annotateCurrentSpan({ "tts.firstChunkMs": t - at }))
            : Effect.void
        ),
        Stream.runForEach((chunk) => publish({ _tag: "UtteranceAudio", utteranceId, chunk })),
        Effect.catch((e) => Effect.logWarning(`[tts] ${e.reason}`)),
        Effect.withSpan("GatewayHub.playback", { attributes: { utteranceId, voice: persona.kokoroVoice } })
      )

      yield* FiberHandle.run(
        playback,
        Effect.uninterruptibleMask((restore) =>
          publish(started).pipe(
            Effect.andThen(restore(audio)),
            Effect.ensuring(publish({ _tag: "UtteranceEnded", utteranceId }))
          )
        )
      )

      yield* recordLater(
        agent
          ? {
            event: "AgentSpoke",
            payload: {
              id: utteranceId,
              agentId: agent.id,
              agentName: persona.name,
              environment: config.environment,
              text: narration.shortSpoken,
              canExpandMore: narration.canExpandMore,
              at,
              threadTitle,
              colorHex: persona.colorHex,
              accentHex: persona.accentHex,
              attachments: narration.attachments
            }
          }
          : {
            event: "HostReplied",
            payload: {
              id: utteranceId,
              environment: config.environment,
              text: narration.shortSpoken,
              at,
              canExpandMore: narration.canExpandMore,
              attachments: narration.attachments
            }
          }
      )
    })

    /** Speaks a reply to something the user did, unless they barged in again since `epoch`. */
    const speakIfCurrent = (epoch: number, utterance: Utterance) =>
      Effect.gen(function*() {
        if ((yield* Ref.get(voiceEpochRef)) !== epoch) {
          yield* Effect.logDebug("[hub] reply not spoken: the user barged in after asking")
          return
        }
        yield* speak(utterance)
      })

    const awaitReply = (threadId: AgentId, runId: string) =>
      Effect.gen(function*() {
        const sinceMs = yield* now
        yield* Ref.update(awaitingRef, HashMap.set(threadId, { runId, sinceMs }))
        // A very fast run can settle before we got here: replay it.
        const settled = HashMap.get(yield* Ref.get(settledRunsRef), runId)
        if (Option.isSome(settled)) {
          yield* Effect.forkIn(
            handleMilestone({ _tag: "RunSettled", threadId, runId, outcome: settled.value.outcome }),
            scope
          )
        }
      })

    /** Routes one utterance and speaks the reply if no barge-in happened since `epoch`. */
    const respondTo = ({ epoch, focusAgentId, source, text }: {
      readonly text: string
      readonly focusAgentId: AgentId | null
      readonly source: "voice" | "typed"
      readonly epoch: number
    }) =>
      Effect.gen(function*() {
        yield* publish({ _tag: "HostThinking", heardText: text, targetHint: focusAgentId })
        yield* recordLater({
          event: "UserSaid",
          payload: {
            id: yield* nextId,
            environment: config.environment,
            text,
            targetAgentId: focusAgentId,
            at: yield* now,
            source
          }
        })
        const agents = yield* listAgents(focusAgentId ? { include: [focusAgentId] } : undefined)
        const routed = yield* host.routeUtterance({ heardText: text, focusAgentId, agents }).pipe(
          Effect.withSpan("GatewayHub.route", { attributes: { focused: focusAgentId !== null } })
        )
        yield* Effect.annotateCurrentSpan({ action: routed.receipt?.kind ?? "reply", speaker: routed.speaker })
        if (routed.receipt) yield* publishReceipt(routed.receipt)
        if (routed.awaitReply) yield* awaitReply(routed.awaitReply.threadId, routed.awaitReply.runId)
        yield* speakIfCurrent(epoch, routed)
        // The fresh listing (status changes from the action) is not on the voice path.
        yield* Effect.forkIn(
          snapshotAgents().pipe(
            Effect.flatMap((updated) => publish({ _tag: "AgentsSnapshot", environment: config.environment, agents: updated })),
            Effect.catch((e) => Effect.logWarning(`[hub] post-utterance snapshot failed: ${e.reason}`))
          ),
          scope
        )
        return { accepted: true, receipt: routed.receipt }
      }).pipe(Effect.withSpan("GatewayHub.respond", { attributes: { source, focused: focusAgentId !== null } }))

    /** A typed (or test) utterance: a barge-in like opening the mic, then the reply. */
    const handleSpokenText = ({ focusAgentId, source = "typed", text }: {
      readonly text: string
      readonly focusAgentId: AgentId | null
      readonly source?: "voice" | "typed" | undefined
    }) => Effect.flatMap(bargeIn, (epoch) => respondTo({ text, focusAgentId, source, epoch }))

    /** Is the user expecting to hear this thread right now (they spoke to it)? Atomic take. */
    const takeAwaited = (threadId: AgentId, runId: string | null) =>
      Effect.gen(function*() {
        const nowMs = yield* now
        return yield* Ref.modify(awaitingRef, (awaiting) => {
          const awaited = HashMap.get(awaiting, threadId)
          const fresh = Option.isSome(awaited) && nowMs - awaited.value.sinceMs < AWAIT_REPLY_MS
          // After a "restart" send the interrupted old run settles first; wait for ours.
          const matches = fresh &&
            (runId === null || awaited.value.runId === "" || awaited.value.runId === runId)
          return [{ awaited: fresh, matches }, matches ? HashMap.remove(awaiting, threadId) : awaiting]
        })
      })

    const rememberSettledRun = (runId: string, outcome: string) =>
      Effect.flatMap(now, (nowMs) =>
        Ref.update(settledRunsRef, (runs) =>
          HashMap.set(
            HashMap.filter(runs, (v) => nowMs - v.atMs < SETTLED_RUN_MEMORY_MS),
            runId,
            { outcome, atMs: nowMs }
          )
        )
      )

    /** Turn keys used by the durable deliveries; ids T3 left empty get a unique key. */
    const turnKey = (prefix: "run" | "input", id: string, agentId: AgentId) =>
      id ? Effect.succeed(`${prefix}:${id}`) : Effect.map(nextId, (unique) => `${prefix}:${agentId}:${unique}`)

    const handleMilestone = (milestone: T3MilestoneEvent): Effect.Effect<void> =>
      Effect.gen(function*() {
        const awaitedBefore = HashMap.has(yield* Ref.get(awaitingRef), milestone.threadId)
        const include = awaitedBefore || milestone._tag === "NeedsInput" ? [milestone.threadId] : []
        const agents = yield* listAgents({ include })
        const agent = agents.find((a) => a.id === milestone.threadId)
        if (!agent) return
        const handsFree = yield* isHandsFree

        if (milestone._tag === "RunSettled") {
          const { awaited, matches } = yield* takeAwaited(agent.id, milestone.runId)
          if (!matches) yield* rememberSettledRun(milestone.runId, milestone.outcome)
          if (awaited && !matches) return // the interrupted earlier run of a restart
          const turnId = yield* turnKey("run", milestone.runId, agent.id)
          const immediate = matches || handsFree
          yield* Effect.annotateCurrentSpan({ turnId, immediate })
          if (!immediate && (yield* deliveries.isKnown(agent.id, turnId))) {
            // Replayed after a restart, or already offered: refresh status, no new banner.
            return yield* publish({ _tag: "AgentUpdated", agent })
          }
          const narration = yield* host.summarizeAgent(agent, milestone.runId).pipe(
            Effect.tapError((e) => Effect.logWarning(`[milestone] no summary for ${agent.id}: ${e.reason}`)),
            Effect.option
          )
          if (Option.isNone(narration)) {
            return yield* publish({ _tag: "AgentUpdated", agent, reason: "run_settled" })
          }
          const spoken = narration.value
          if (immediate) {
            yield* publish({ _tag: "AgentUpdated", agent, reason: "run_settled", spokenSummary: spoken.shortSpoken })
            yield* speak({ speaker: "agent", agent, narration: spoken, receipt: null })
            return yield* background("recordSpoken", deliveries.recordSpoken(agent.id, turnId))
          }
          const offered = yield* deliveries.offer({
            agentId: agent.id,
            turnId,
            kind: "run_settled",
            spokenText: spoken.shortSpoken,
            canExpandMore: spoken.canExpandMore,
            attachments: spoken.attachments,
            offeredAtMs: yield* now
          })
          return yield* publish(
            offered === "offered"
              ? {
                _tag: "AgentUpdated",
                agent: withUnheard(agent, spoken.shortSpoken),
                reason: "run_settled",
                spokenSummary: spoken.shortSpoken
              }
              : { _tag: "AgentUpdated", agent }
          )
        }

        if (milestone._tag === "NeedsInput") {
          const { matches } = yield* takeAwaited(agent.id, null)
          const turnId = yield* turnKey("input", milestone.requestId, agent.id)
          const immediate = matches || handsFree
          const summary = agent.pending?.summary
          const spokenPrompt = summary && summary !== PLACEHOLDER_SUMMARY
            ? `${agent.persona.name} asks: ${summary}`
            : milestone.kind === "approval"
            ? `${agent.persona.name} needs your approval on ${agent.title}.`
            : `${agent.persona.name} has a question on ${agent.title}.`
          const narration = sanitizeForSpeech(spokenPrompt)
          yield* Effect.annotateCurrentSpan({ turnId, immediate })
          if (immediate) {
            yield* publish({ _tag: "AgentUpdated", agent, reason: "needs_input" })
            yield* publish({ _tag: "AgentWaiting", agent, chime: config.environment, spokenPrompt })
            yield* speak({ speaker: "agent", agent, narration, receipt: null })
            return yield* background("recordSpoken", deliveries.recordSpoken(agent.id, turnId))
          }
          const offered = yield* deliveries.offer({
            agentId: agent.id,
            turnId,
            kind: "needs_input",
            spokenText: narration.shortSpoken,
            canExpandMore: narration.canExpandMore,
            attachments: narration.attachments,
            offeredAtMs: yield* now
          })
          const shown = offered === "offered" ? withUnheard(agent, narration.shortSpoken) : agent
          yield* publish({ _tag: "AgentUpdated", agent: shown, reason: "needs_input" })
          // The chime and banner only for a new question, not for one replayed after a restart.
          if (offered === "offered") {
            yield* publish({ _tag: "AgentWaiting", agent: shown, chime: config.environment, spokenPrompt })
          }
          return
        }

        yield* publish({ _tag: "AgentUpdated", agent, reason: "input_resolved" })
        if (milestone.requestId) {
          yield* background("withdraw", deliveries.withdraw(agent.id, `input:${milestone.requestId}`))
        }
      }).pipe(
        Effect.catch((e) => Effect.logWarning(`[milestone] ${milestone._tag} ${milestone.threadId}: ${e.reason}`)),
        Effect.withSpan("GatewayHub.milestone", {
          attributes: { milestone: milestone._tag, threadId: milestone.threadId }
        })
      )

    // Forward T3 live milestones into GatewayEvents (waiting chimes, banners, spoken replies).
    yield* Effect.forkScoped(
      t3.milestones.pipe(
        Stream.runForEach(handleMilestone),
        Effect.catch((e) => Effect.logError(`[hub] T3 milestone stream ended: ${e.reason}`))
      )
    )

    const subscribe = (clientId: string): Stream.Stream<GatewayEvent, GatewayUnavailable> =>
      Stream.unwrap(
        Effect.gen(function*() {
          // Subscribe before taking the snapshot so nothing published in between is lost.
          const subscription = yield* PubSub.subscribe(pubsub)
          yield* Effect.acquireRelease(
            Ref.update(subscribersRef, (m) => HashMap.set(m, clientId, Option.getOrElse(HashMap.get(m, clientId), () => 0) + 1)),
            () =>
              Effect.gen(function*() {
                const remaining = yield* Ref.modify(subscribersRef, (m) => {
                  const count = Option.getOrElse(HashMap.get(m, clientId), () => 1) - 1
                  return [count, count <= 0 ? HashMap.remove(m, clientId) : HashMap.set(m, clientId, count)]
                })
                // A client that went away no longer keeps hands-free on.
                if (remaining <= 0) yield* Ref.update(handsFreeRef, HashMap.remove(clientId))
              })
          )
          const agents = yield* snapshotAgents().pipe(
            Effect.mapError((e) => new GatewayUnavailable({ reason: e.reason }))
          )
          return Stream.concat(
            Stream.succeed<GatewayEvent>({ _tag: "AgentsSnapshot", environment: config.environment, agents }),
            Stream.fromSubscription(subscription)
          )
        })
      )

    const failSession = (session: MicSession, error: SpeechError) =>
      Queue.fail(session.results, error).pipe(Effect.andThen(Effect.fail(error)))

    const closeMic = (sessionId: SessionId) =>
      Effect.gen(function*() {
        const taken = yield* Ref.modify(sessionsRef, (m) => [HashMap.get(m, sessionId), HashMap.remove(m, sessionId)])
        if (Option.isNone(taken)) return // already closed: CloseMic is idempotent
        const session = taken.value
        yield* Ref.update(closedSessionsRef, (ids) => [sessionId, ...ids].slice(0, CLOSED_SESSION_MEMORY))
        yield* Effect.annotateCurrentSpan({ pcmBytes: session.byteLength, sampleRate: session.sampleRate })

        if (session.byteLength < MIN_PCM_BYTES) {
          // An empty or accidental press: nothing to transcribe or route.
          yield* Queue.offer(session.results, new SttResult({ text: "", partial: false, durationMs: 0 }))
          yield* Queue.end(session.results)
          return
        }

        const pcm = concatChunks(session.chunks, session.byteLength)
        const sttResult = yield* stt.transcribePcm16(pcm, session.sampleRate).pipe(
          Effect.withSpan("GatewayHub.stt", { attributes: { pcmBytes: pcm.byteLength } }),
          Effect.catch((e) => failSession(session, e))
        )
        yield* Effect.annotateCurrentSpan({ "stt.durationMs": sttResult.durationMs, "stt.chars": sttResult.text.length })
        yield* Queue.offer(session.results, sttResult)
        yield* Queue.end(session.results)
        if (sttResult.text.length > 0) {
          yield* respondTo({ text: sttResult.text, focusAgentId: session.focusAgentId, source: "voice", epoch: session.epoch })
        }
      }).pipe(Effect.withSpan("GatewayHub.closeMic"))

    return GatewayHub.of({
      events: Stream.fromPubSub(pubsub),
      subscribe,
      listAgents,
      snapshotAgents,
      handleMilestone,
      setHandsFree,
      handleSpokenText,
      closeMic,

      openMic: ({ clientId, focusAgentId, handsFree, sessionId }) =>
        Effect.gen(function*() {
          // Barge-in: opening the mic cuts any active playback immediately.
          const epoch = yield* bargeIn
          yield* setHandsFree(clientId ?? LEGACY_CLIENT, handsFree)
          const results = yield* Queue.unbounded<SttResult, SpeechError | Cause.Done>()
          const session: MicSession = {
            sessionId,
            focusAgentId,
            chunks: Chunk.empty(),
            byteLength: 0,
            sampleRate: 16_000,
            results,
            epoch
          }
          const replaced = yield* Ref.modify(sessionsRef, (m) => [HashMap.get(m, sessionId), HashMap.set(m, sessionId, session)])
          // Re-opening a session id ends the earlier capture's result stream.
          if (Option.isSome(replaced)) yield* Queue.end(replaced.value.results)
          return Stream.fromQueue(results).pipe(
            // The app went away mid-capture: drop the buffered audio. A no-op after CloseMic took it.
            Stream.ensuring(
              Ref.update(sessionsRef, (m) =>
                Option.exists(HashMap.get(m, sessionId), (s) => s.results === results) ? HashMap.remove(m, sessionId) : m
              )
            )
          )
        }).pipe(Effect.withSpan("GatewayHub.openMic", { attributes: { handsFree, focused: focusAgentId !== null } })),

      pushAudio: (sessionId, chunk) =>
        Effect.gen(function*() {
          const appended = yield* Ref.modify(sessionsRef, (m) => {
            const session = HashMap.get(m, sessionId)
            if (Option.isNone(session)) return [false, m]
            const s = session.value
            return [
              true,
              HashMap.set(m, sessionId, {
                ...s,
                chunks: Chunk.append(s.chunks, chunk.pcm16),
                byteLength: s.byteLength + chunk.pcm16.byteLength,
                sampleRate: s.byteLength === 0 ? chunk.sampleRate : s.sampleRate
              })
            ]
          })
          if (appended) return
          if ((yield* Ref.get(closedSessionsRef)).includes(sessionId)) {
            // A frame that raced CloseMic: the capture is already being transcribed.
            return yield* Effect.logDebug(`[hub] dropped a late audio frame for closed session ${sessionId}`)
          }
          return yield* new SpeechError({ stage: "stt", reason: `Unknown mic session ${sessionId}` })
        }),

      requestMore: (agentId) =>
        Effect.gen(function*() {
          const epoch = yield* bargeIn
          const agents = yield* listAgents(agentId ? { include: [agentId] } : undefined)
          const expanded = yield* host.expandLastMore(agentId, agents)
          yield* speakIfCurrent(epoch, expanded)
          return true
        }).pipe(Effect.withSpan("GatewayHub.requestMore")),

      hearWaiting: (agentId) =>
        Effect.gen(function*() {
          const epoch = yield* bargeIn
          const [agents, pending] = yield* Effect.all([
            listAgents({ include: [agentId] }),
            deliveries.pending(agentId).pipe(
              Effect.catch((e) =>
                Effect.logWarning(`[hub] pending delivery lookup failed for ${agentId}: ${e.reason}`).pipe(
                  Effect.as<PendingDelivery | null>(null)
                )
              )
            )
          ], { concurrency: 2 })
          const agent = agents.find((a) => a.id === agentId)
          if (!agent) {
            return yield* new SpeechError({ stage: "host", reason: `Agent ${agentId} not found` })
          }
          yield* Effect.annotateCurrentSpan({ pendingDelivery: pending !== null })
          if (pending) {
            // Speak exactly what the delivery holds, then let its workflow mark it delivered.
            const narration: SpokenNarration = {
              shortSpoken: pending.spokenText,
              fullSpoken: pending.spokenText,
              canExpandMore: pending.canExpandMore,
              attachments: pending.attachments
            }
            yield* speakIfCurrent(epoch, { speaker: "agent", agent, narration, receipt: null })
            yield* Effect.forkIn(deliveries.markHeard(pending), scope)
            return true
          }
          const narration = yield* host.summarizeAgent(agent)
          yield* speakIfCurrent(epoch, { speaker: "agent", agent, narration, receipt: null })
          return true
        }).pipe(Effect.withSpan("GatewayHub.hearWaiting", { attributes: { agentId } })),

      interruptActive: ({ agentId, interruptThread }) =>
        Effect.gen(function*() {
          const stoppedAudio = yield* stopPlayback
          yield* Ref.update(voiceEpochRef, (n) => n + 1)
          if (!interruptThread || !agentId) return { interrupted: stoppedAudio, receipt: null }
          const agents = yield* listAgents({ include: [agentId] }).pipe(
            Effect.catch((e) =>
              Effect.logWarning(`[hub] listing for interrupt failed: ${e.reason}`).pipe(Effect.as<ReadonlyArray<Agent>>([]))
            )
          )
          const agent = agents.find((a) => a.id === agentId)
          const ok = yield* t3.interruptThread(agentId, "Voice barge-in interrupt").pipe(
            Effect.as(true),
            Effect.catch((e) => Effect.logWarning(`[hub] interrupting ${agentId} failed: ${e.reason}`).pipe(Effect.as(false)))
          )
          if (!ok || !agent) return { interrupted: stoppedAudio, receipt: null }
          const receipt = new ActionReceipt({
            id: yield* nextId,
            kind: "interrupted",
            summary: `Interrupted ${agent.persona.name} · ${agent.title}`,
            heardText: "(barge-in)",
            agentId: agent.id,
            agentName: agent.persona.name,
            environment: config.environment,
            timestampMs: yield* now
          })
          yield* publishReceipt(receipt)
          return { interrupted: true, receipt }
        }).pipe(Effect.withSpan("GatewayHub.interrupt", { attributes: { interruptThread } })),

      respondPending: ({ agentId, answer, decision, heardText, kind, requestId }) =>
        Effect.gen(function*() {
          const agents = yield* listAgents({ include: [agentId] }).pipe(
            Effect.mapError((e) => new GatewayUnavailable({ reason: e.reason }))
          )
          const agent = agents.find((a) => a.id === agentId)
          if (!agent) return yield* new AgentNotFound({ agentId })
          if (kind === "approval") {
            yield* t3.respondApproval({ threadId: agentId, requestId, decision })
          } else {
            yield* t3.answerQuestion({ threadId: agentId, requestId, answer: answer ?? heardText })
          }
          const receipt = new ActionReceipt({
            id: yield* nextId,
            kind: kind === "approval" ? "approved" : "answered",
            summary: kind === "approval"
              ? `${decision === "accept" ? "Approved" : "Declined"} · ${agent.persona.name} (${agent.title})`
              : `Answered ${agent.persona.name} · ${agent.title}`,
            heardText,
            agentId,
            agentName: agent.persona.name,
            environment: config.environment,
            timestampMs: yield* now
          })
          yield* publishReceipt(receipt)
          // The question is answered: it is no longer something to hear.
          yield* background("withdraw", deliveries.withdraw(agentId, `input:${requestId}`))
          return receipt
        }).pipe(Effect.withSpan("GatewayHub.respondPending", { attributes: { kind, decision } }))
    })
  })
)
