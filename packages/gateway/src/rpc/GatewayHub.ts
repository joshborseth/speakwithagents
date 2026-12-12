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
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberHandle,
  HashMap,
  Layer,
  Option,
  PubSub,
  Queue,
  Ref,
  Schedule,
  Semaphore,
  Stream
} from "effect"
import { selectAgentThreads, toAgentView } from "../agents/AgentView.ts"
import { PersonaRegistry } from "../agents/PersonaRegistry.ts"
import { type PendingDelivery } from "../cluster/AgentThread.ts"
import { DeliveryNotices } from "../cluster/DeliveryNotices.ts"
import { TurnDeliveries } from "../cluster/TurnDeliveries.ts"
import { GatewayConfig } from "../config/GatewayConfig.ts"
import { type SpeechEntry, SpeechJournal } from "../eventlog/SpeechJournal.ts"
import { Stt } from "../speech/Stt.ts"
import { Tts } from "../speech/Tts.ts"
import { approvalSentence, pendingDetailAttachment } from "../t3/ApprovalDescription.ts"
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

/**
 * Audio (and possibly the close) of a session whose `OpenMic` has not been handled yet. The app
 * sends OpenMic, PushAudio..., CloseMic on one socket, but the RPC server runs each request in
 * its own fiber, so a frame can be handled before its OpenMic registered the session.
 */
interface EarlySession {
  readonly chunks: Chunk.Chunk<Uint8Array>
  readonly byteLength: number
  readonly sampleRate: number
  readonly closeRequested: boolean
  /** More audio arrived than one capture may hold; the session fails as soon as it opens. */
  readonly tooLong: boolean
  readonly atMs: number
}

const emptyEarly = (atMs: number): EarlySession => ({
  chunks: Chunk.empty(),
  byteLength: 0,
  sampleRate: 16_000,
  closeRequested: false,
  tooLong: false,
  atMs
})

/** Adds to one early session, dropping expired ones and the oldest beyond the cap. */
const updateEarly = (
  early: HashMap.HashMap<SessionId, EarlySession>,
  sessionId: SessionId,
  nowMs: number,
  f: (s: EarlySession) => EarlySession
) => {
  const live = HashMap.filter(early, (s) => nowMs - s.atMs < EARLY_SESSION_MS)
  const next = HashMap.set(live, sessionId, f(Option.getOrElse(HashMap.get(live, sessionId), () => emptyEarly(nowMs))))
  if (HashMap.size(next) <= EARLY_SESSION_MEMORY) return next
  const oldest = [...HashMap.entries(next)].sort(([, a], [, b]) => a.atMs - b.atMs)[0]
  return oldest ? HashMap.remove(next, oldest[0]) : next
}

/**
 * When an utterance may still start: the voice epoch it was decided in (any barge-in since then,
 * or an open capture, cancels it) and whether it may cut into something already playing (an
 * answer the user asked for may; an unasked hands-free update may not).
 */
interface SpeakGate {
  readonly epoch: number
  readonly overPlayback: boolean
  /** Events that belong to this line (an agent update, a waiting chime): published only if it starts, just before it. */
  readonly announce?: Effect.Effect<void> | undefined
}

/** A message the user spoke to an agent; its reply is spoken when that run settles. */
interface AwaitedReply {
  readonly runId: string
  readonly sinceMs: number
  /** The voice epoch of the utterance; after a later barge-in the reply is offered, not spoken. */
  readonly epoch: number
  /**
   * Set while the utterance to this thread is still being routed (the run id is not known
   * yet). Milestones of the thread that arrive meanwhile (T3 settling the busy run it
   * interrupted, or a very fast reply) wait here and are applied once routing settles the await.
   */
  readonly routing?: ReadonlyArray<T3MilestoneEvent>
  /** How many utterances to this thread are being routed right now (the slot is shared). */
  readonly routers?: number
  /** The run an utterance that already finished routing started, while another still routes. */
  readonly resolvedRunId?: string
}

const AWAIT_REPLY_MS = 30 * 60 * 1000
/** How long a run that settled before we started awaiting it is remembered (the fast-run race). */
const SETTLED_RUN_MEMORY_MS = 120_000
/** Recently closed mic sessions, so a late `PushAudio` is dropped instead of failing. */
const CLOSED_SESSION_MEMORY = 32
/** Mic sessions whose `PushAudio`/`CloseMic` arrived before their `OpenMic`, kept this long and at most this many. */
const EARLY_SESSION_MS = 60_000
const EARLY_SESSION_MEMORY = 32
/** Below this much audio (50 ms at 16 kHz) there is nothing to transcribe. */
const MIN_PCM_BYTES = 1_600
/** One capture holds at most 5 minutes of 16 kHz PCM16 (9.6 MB); more fails the session. */
export const MAX_SESSION_BYTES = 5 * 60 * 16_000 * 2
/** Events buffered for one subscriber. A subscriber this far behind on control events is dropped. */
export const SUBSCRIBER_QUEUE_CAPACITY = 1_024
/** Above this many queued events, a slow subscriber's audio chunks are dropped (control events are not). */
export const SUBSCRIBER_AUDIO_LIMIT = 768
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

/** Run outcomes that mean the run was stopped before replying; nothing in them is worth speaking. */
const STOPPED_OUTCOMES: ReadonlySet<string> = new Set(["interrupted", "cancelled", "canceled", "rolled_back"])
const isStoppedOutcome = (outcome: string) => STOPPED_OUTCOMES.has(outcome)

const withUnheard = (agent: Agent, spokenText: string) => new Agent({ ...agent, unheardSummary: spokenText })

export const GatewayHubLive: Layer.Layer<
  GatewayHub,
  never,
  GatewayConfig | T3Client | HostRouter | PersonaRegistry | Stt | Tts | TurnDeliveries | DeliveryNotices | SpeechJournal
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
    const notices = yield* DeliveryNotices

    const scope = yield* Effect.scope
    const pubsub = yield* PubSub.unbounded<GatewayEvent>()
    /** The utterance being spoken; replacing or clearing it interrupts the previous one. */
    const playback = yield* FiberHandle.make<void, never>()
    /** Serializes starting an utterance, so the previous one has ended before the next starts. */
    const playbackLock = yield* Semaphore.make(1)
    /** Bumped on every barge-in; a reply computed before the latest barge-in is not spoken. */
    const voiceEpochRef = yield* Ref.make(0)
    const sessionsRef = yield* Ref.make(HashMap.empty<SessionId, MicSession>())
    const closedSessionsRef = yield* Ref.make<ReadonlyArray<SessionId>>([])
    const earlySessionsRef = yield* Ref.make(HashMap.empty<SessionId, EarlySession>())
    const awaitingRef = yield* Ref.make(HashMap.empty<AgentId, AwaitedReply>())
    /**
     * Recently settled runs (runId -> outcome, and whether that settle already answered an
     * await), for the fast-run race: a run can settle before `awaitReply` learns its id.
     */
    const settledRunsRef = yield* Ref.make(
      HashMap.empty<string, { readonly outcome: string; readonly atMs: number; readonly handled: boolean }>()
    )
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
        const { personas: assigned, renamed } = yield* personas.assignReporting(selected.map((t) => t.threadId))
        if (renamed.length > 0) {
          // A name the app shows changed hands: never silently, the app gets a fresh snapshot.
          yield* Effect.logInfo(`[hub] persona changed for ${renamed.length} thread(s); sending a snapshot`)
          yield* Effect.forkIn(
            snapshotAgents().pipe(
              Effect.flatMap((agents) => publish({ _tag: "AgentsSnapshot", environment: config.environment, agents })),
              Effect.catch((e) => Effect.logWarning(`[hub] snapshot after a rename failed: ${e.reason}`))
            ),
            scope
          )
        }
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

    /**
     * Barge-in: start a new voice epoch, then stop playback; returns that epoch. The epoch moves
     * first so an utterance whose playback fiber starts after the stop sees it and stays silent.
     */
    const bargeIn = Effect.flatMap(Ref.updateAndGet(voiceEpochRef, (n) => n + 1), (epoch) => Effect.as(stopPlayback, epoch))

    const publishReceipt = (receipt: ActionReceipt) =>
      publish({ _tag: "ActionExecuted", receipt }).pipe(
        Effect.andThen(recordLater({ event: "ActionExecuted", payload: { receipt } }))
      )

    /**
     * Speaks one utterance if `gate` still holds when it would start; true if it started.
     *
     * The decision and the start are one step: the gate is checked again inside the playback
     * lock after the previous utterance has stopped (which can take as long as its TTS stream
     * takes to end), and once more as the first thing the playback fiber does, immediately before
     * `UtteranceStarted`. `bargeIn` moves the epoch before it stops playback, so a fiber that
     * starts after a barge-in always sees it. `UtteranceStarted` and the TTS stream run inside the
     * playback fiber, so an interrupt can never leave a started utterance without `UtteranceEnded`.
     */
    const speak = Effect.fn("GatewayHub.speak")(function*(utterance: Utterance, gate: SpeakGate) {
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

      const startedPlaying = yield* playbackLock.withPermits(1)(
        Effect.gen(function*() {
          const previous = yield* FiberHandle.get(playback)
          // A hands-free update never cuts into something already playing.
          if (!gate.overPlayback && Option.isSome(previous) && previous.value.pollUnsafe() === undefined) return false
          if (!(yield* gateHolds(gate))) return false
          // Stop the previous utterance and wait for its UtteranceEnded before this one starts.
          if (Option.isSome(previous)) yield* Fiber.interrupt(previous.value)
          // Stopping it took a while: the user may have opened the mic or barged in meanwhile.
          if (!(yield* gateHolds(gate))) return false
          const decided = yield* Deferred.make<boolean>()
          const fiber = yield* FiberHandle.run(
            playback,
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function*() {
                const ok = yield* gateHolds(gate)
                yield* Deferred.succeed(decided, ok)
                if (!ok) return
                if (gate.announce) yield* gate.announce
                yield* publish(started).pipe(
                  Effect.andThen(restore(audio)),
                  Effect.ensuring(publish({ _tag: "UtteranceEnded", utteranceId }))
                )
              })
            )
          )
          // A fiber cleared by a barge-in before it ran never decides: it did not start.
          return yield* Effect.raceFirst(Deferred.await(decided), Effect.as(Fiber.await(fiber), false))
        })
      )
      yield* Effect.annotateCurrentSpan({ started: startedPlaying })
      if (!startedPlaying) {
        yield* Effect.logDebug(`[hub] ${utterance.speaker} line not started: the user barged in or opened the mic`)
        return false
      }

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
      return true
    })

    /**
     * Speaks a reply to something the user did, unless they barged in again since `epoch` (by
     * the time it would start). True if it was spoken.
     */
    const speakIfCurrent = (epoch: number, utterance: Utterance) =>
      Effect.gen(function*() {
        if ((yield* Ref.get(voiceEpochRef)) !== epoch) {
          yield* Effect.logDebug("[hub] reply not spoken: the user barged in after asking")
          return false
        }
        return yield* speak(utterance, { epoch, overPlayback: true })
      })

    const micOpen = Effect.map(Ref.get(sessionsRef), (m) => HashMap.size(m) > 0)
    /** Still true at the moment an utterance would start: same voice epoch, and no capture open. */
    const gateHolds = (gate: SpeakGate) =>
      Effect.gen(function*() {
        if (yield* micOpen) return false
        return (yield* Ref.get(voiceEpochRef)) === gate.epoch
      })
    const isPlaying = Effect.map(FiberHandle.get(playback), Option.isSome)

    /**
     * May an agent update be spoken right now, without the user asking for it this moment?
     * Never while a capture is open (the user is talking), never after a barge-in since the
     * milestone began (`startEpoch`). An awaited reply also needs the epoch of the utterance
     * that asked for it; a hands-free update never talks over something already playing.
     */
    const maySpeakMilestone = (startEpoch: number, awaitedEpoch: number | null) =>
      Effect.gen(function*() {
        if (yield* micOpen) return false
        const epoch = yield* Ref.get(voiceEpochRef)
        if (epoch !== startEpoch) return false
        if (awaitedEpoch !== null) return awaitedEpoch === epoch
        return !(yield* isPlaying)
      })

    const awaitReply = (threadId: AgentId, runId: string, epoch: number) =>
      Effect.gen(function*() {
        const sinceMs = yield* now
        const settled = HashMap.get(yield* Ref.get(settledRunsRef), runId)
        // It already settled and was spoken as the awaited reply: nothing left to wait for.
        if (Option.exists(settled, (s) => s.handled)) return
        yield* Ref.update(awaitingRef, HashMap.set(threadId, { runId, sinceMs, epoch }))
        // A very fast run can settle before we got here: replay it.
        if (Option.isSome(settled)) {
          yield* Effect.forkIn(
            handleMilestone({ _tag: "RunSettled", threadId, runId, outcome: settled.value.outcome }),
            scope
          )
        }
      })

    /**
     * Before routing to a focused thread: hold its milestones until routing knows the run. A
     * second utterance to the same thread while the first is still routing joins the slot.
     */
    const beginRouting = (threadId: AgentId, epoch: number) =>
      Effect.flatMap(now, (sinceMs) =>
        Ref.update(awaitingRef, (awaiting) => {
          const slot = HashMap.get(awaiting, threadId)
          if (Option.isSome(slot) && slot.value.routing !== undefined) {
            return HashMap.set(awaiting, threadId, { ...slot.value, epoch, routers: (slot.value.routers ?? 1) + 1 })
          }
          return HashMap.set(awaiting, threadId, { runId: "", sinceMs, epoch, routing: [], routers: 1 })
        }))

    /**
     * One utterance's routing to `threadId` finished (successfully with `runId`, or not at all
     * with null). When the last one finishes: await the run (the latest one started, if any),
     * then apply the milestones held meanwhile, in order, against that await.
     */
    const endRouting = (threadId: AgentId, runId: string | null) =>
      Effect.gen(function*() {
        const sinceMs = yield* now
        const held = yield* Ref.modify(awaitingRef, (awaiting): [ReadonlyArray<T3MilestoneEvent>, HashMap.HashMap<AgentId, AwaitedReply>] => {
          const slot = HashMap.get(awaiting, threadId)
          if (Option.isNone(slot) || slot.value.routing === undefined) return [[], awaiting]
          const routers = (slot.value.routers ?? 1) - 1
          const resolved = runId ?? slot.value.resolvedRunId
          if (routers > 0) {
            return [[], HashMap.set(awaiting, threadId, {
              ...slot.value,
              routers,
              ...(resolved !== undefined ? { resolvedRunId: resolved } : {})
            })]
          }
          return [
            slot.value.routing,
            resolved === undefined
              ? HashMap.remove(awaiting, threadId)
              : HashMap.set(awaiting, threadId, { runId: resolved, sinceMs, epoch: slot.value.epoch })
          ]
        })
        if (held.length > 0) {
          yield* Effect.forkIn(Effect.forEach(held, handleMilestone, { discard: true }), scope)
        }
      })

    /** Holds a milestone of a thread being routed to; true if it was held. */
    const holdWhileRouting = (milestone: T3MilestoneEvent) =>
      Ref.modify(awaitingRef, (awaiting) => {
        const slot = HashMap.get(awaiting, milestone.threadId)
        if (Option.isNone(slot) || slot.value.routing === undefined) return [false, awaiting]
        return [true, HashMap.set(awaiting, milestone.threadId, { ...slot.value, routing: [...slot.value.routing, milestone] })]
      })

    /** Routes one utterance and speaks the reply if no barge-in happened since `epoch`. */
    const respondTo = ({ epoch, focusAgentId, source, text }: {
      readonly text: string
      readonly focusAgentId: AgentId | null
      readonly source: "voice" | "typed"
      readonly epoch: number
    }) =>
      Effect.gen(function*() {
        // The live line and its logged copy share one id, so clients can de-duplicate them.
        const userSaidId = yield* nextId
        yield* publish({ _tag: "HostThinking", heardText: text, targetHint: focusAgentId, userSaidId })
        yield* recordLater({
          event: "UserSaid",
          payload: {
            id: userSaidId,
            environment: config.environment,
            text,
            targetAgentId: focusAgentId,
            at: yield* now,
            source
          }
        })
        const agents = yield* listAgents(focusAgentId ? { include: [focusAgentId] } : undefined)
        const route = host.routeUtterance({ heardText: text, focusAgentId, agents }).pipe(
          Effect.withSpan("GatewayHub.route", { attributes: { focused: focusAgentId !== null } })
        )
        // A focused utterance holds the thread's milestones while it routes. Every way out
        // (success, failure, defect, the client dropping the request) releases that slot and
        // applies what was held; otherwise the thread would never be announced again.
        const routed = focusAgentId === null ? yield* route : yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function*() {
            yield* beginRouting(focusAgentId, epoch)
            const exit = yield* Effect.exit(restore(route))
            yield* endRouting(
              focusAgentId,
              Exit.isSuccess(exit) && exit.value.awaitReply?.threadId === focusAgentId ? exit.value.awaitReply.runId : null
            )
            return yield* exit
          })
        )
        yield* Effect.annotateCurrentSpan({ action: routed.receipt?.kind ?? "reply", speaker: routed.speaker })
        if (routed.receipt) yield* publishReceipt(routed.receipt)
        if (routed.awaitReply && routed.awaitReply.threadId !== focusAgentId) {
          yield* awaitReply(routed.awaitReply.threadId, routed.awaitReply.runId, epoch)
        }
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
      }).pipe(
        // A failed utterance reaches the app as an error; the log keeps the cause for debugging.
        Effect.tapError((e) =>
          Effect.logWarning(
            `[hub] utterance failed (${focusAgentId ? `to ${focusAgentId}` : "unfocused"}, "${text.slice(0, 80)}"): ${e._tag}: ${e.reason}`
          )
        ),
        Effect.withSpan("GatewayHub.respond", { attributes: { source, focused: focusAgentId !== null } })
      )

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
          // runId "" awaits any run (a provisional await, or T3 gave no run id).
          const matches = fresh &&
            (runId === null || awaited.value.runId === "" || awaited.value.runId === runId)
          const epoch = Option.isSome(awaited) ? awaited.value.epoch : null
          return [{ awaited: fresh, matches, epoch }, matches ? HashMap.remove(awaiting, threadId) : awaiting]
        })
      })

    const rememberSettledRun = (runId: string, outcome: string, handled: boolean) =>
      Effect.flatMap(now, (nowMs) =>
        Ref.update(settledRunsRef, (runs) =>
          HashMap.set(
            HashMap.filter(runs, (v) => nowMs - v.atMs < SETTLED_RUN_MEMORY_MS),
            runId,
            { outcome, atMs: nowMs, handled }
          )
        )
      )

    /** Turn keys used by the durable deliveries; ids T3 left empty get a unique key. */
    const turnKey = (prefix: "run" | "input", id: string, agentId: AgentId) =>
      id ? Effect.succeed(`${prefix}:${id}`) : Effect.map(nextId, (unique) => `${prefix}:${agentId}:${unique}`)

    const handleMilestone = (milestone: T3MilestoneEvent): Effect.Effect<void> =>
      Effect.gen(function*() {
        // The user is talking to this thread right now: apply it once routing knows the run.
        if (yield* holdWhileRouting(milestone)) return
        const startEpoch = yield* Ref.get(voiceEpochRef)
        // Raised while the gateway was down (T3 replays it on connect): banner only, never spoken.
        const replay = milestone.replay === true
        const awaitedBefore = HashMap.has(yield* Ref.get(awaitingRef), milestone.threadId)
        const include = awaitedBefore || milestone._tag === "NeedsInput" ? [milestone.threadId] : []
        const agents = yield* listAgents({ include })
        const agent = agents.find((a) => a.id === milestone.threadId)
        if (!agent) return
        const handsFree = yield* isHandsFree
        yield* Effect.annotateCurrentSpan({ replay })

        if (milestone._tag === "RunSettled" && isStoppedOutcome(milestone.outcome)) {
          // An interrupted or cancelled run (typically the busy run T3 stopped because the user
          // just spoke to this thread) has no reply to speak. It never takes the awaited-reply
          // slot of the new run and never creates a banner or a delivery. If the user was
          // awaiting this very run, the wait is over; if that await is registered only after
          // this settle (the fast-run race), the remembered outcome replays here and ends it.
          const endedAwait = yield* Ref.modify(awaitingRef, (awaiting) =>
            Option.exists(HashMap.get(awaiting, agent.id), (a) => a.runId !== "" && a.runId === milestone.runId)
              ? [true, HashMap.remove(awaiting, agent.id)]
              : [false, awaiting])
          yield* rememberSettledRun(milestone.runId, milestone.outcome, endedAwait)
          yield* Effect.annotateCurrentSpan({ stopped: milestone.outcome })
          return yield* publish({ _tag: "AgentUpdated", agent })
        }

        if (milestone._tag === "RunSettled") {
          // Another run of a thread we await (not the stopped one, handled above) is a real
          // reply too; it is offered or spoken like any unawaited turn and the await stays.
          const { epoch: awaitedEpoch, matches } = replay
            ? { epoch: null, matches: false }
            : yield* takeAwaited(agent.id, milestone.runId)
          yield* rememberSettledRun(milestone.runId, milestone.outcome, matches)
          const turnId = yield* turnKey("run", milestone.runId, agent.id)
          const gateEpoch = matches ? awaitedEpoch : null
          const wantsNow = !replay && (matches || handsFree)
          const immediate = wantsNow && (yield* maySpeakMilestone(startEpoch, gateEpoch))
          yield* Effect.annotateCurrentSpan({ turnId, immediate, wantsNow })
          if (!immediate && (yield* deliveries.isKnown(agent.id, turnId))) {
            // Replayed after a restart, or already offered: refresh status, no new banner.
            return yield* publish({ _tag: "AgentUpdated", agent })
          }
          // One decision drives both bookkeepings: a turn spoken now is recorded spoken in
          // `TurnDeliveries` (durable: never offered again) and becomes the Host's "last spoken"
          // (in memory: what an unfocused "more" expands). A turn only offered is neither.
          const narration = yield* host.summarizeAgent(agent, milestone.runId, { markSpoken: immediate }).pipe(
            Effect.tapError((e) => Effect.logWarning(`[milestone] no summary for ${agent.id}: ${e.reason}`)),
            Effect.option
          )
          if (Option.isNone(narration)) {
            return yield* publish({ _tag: "AgentUpdated", agent, reason: "run_settled" })
          }
          const spoken = narration.value
          // Summarizing takes a moment: the user may have opened the mic or barged in meanwhile.
          if (
            immediate && (yield* maySpeakMilestone(startEpoch, gateEpoch)) &&
            (yield* speak(
              { speaker: "agent", agent, narration: spoken, receipt: null },
              {
                epoch: startEpoch,
                overPlayback: gateEpoch !== null,
                announce: Effect.asVoid(
                  publish({ _tag: "AgentUpdated", agent, reason: "run_settled", spokenSummary: spoken.shortSpoken })
                )
              }
            ))
          ) {
            return yield* background("recordSpoken", deliveries.recordSpoken(agent.id, turnId))
          }
          if (wantsNow) yield* Effect.logInfo(`[milestone] ${agent.id}: not speaking over the user; offered instead`)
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
          if (replay && agent.pending === null) {
            // A question from before the restart that is no longer open: status only.
            return yield* publish({ _tag: "AgentUpdated", agent })
          }
          const { epoch: awaitedEpoch, matches } = replay
            ? { epoch: null, matches: false }
            : yield* takeAwaited(agent.id, null)
          const turnId = yield* turnKey("input", milestone.requestId, agent.id)
          const gateEpoch = matches ? awaitedEpoch : null
          const wantsNow = !replay && (matches || handsFree)
          const immediate = wantsNow && (yield* maySpeakMilestone(startEpoch, gateEpoch))
          const pending = agent.pending
          const summary = pending?.summary
          const spokenPrompt = summary && summary !== PLACEHOLDER_SUMMARY
            ? pending?.kind === "approval"
              ? approvalSentence(agent.persona.name, summary)
              : `${agent.persona.name} asks: ${summary}`
            : milestone.kind === "approval"
            ? `${agent.persona.name} needs your approval on ${agent.title}.`
            : `${agent.persona.name} has a question on ${agent.title}.`
          // The approval's raw request (a command or path) is shown, never spoken.
          const detail = pendingDetailAttachment(pending)
          const spoken = sanitizeForSpeech(spokenPrompt)
          const narration = detail ? { ...spoken, attachments: [detail, ...spoken.attachments] } : spoken
          yield* Effect.annotateCurrentSpan({ turnId, immediate, wantsNow })
          if (
            immediate &&
            (yield* speak(
              { speaker: "agent", agent, narration, receipt: null },
              {
                epoch: startEpoch,
                overPlayback: gateEpoch !== null,
                announce: publish({ _tag: "AgentUpdated", agent, reason: "needs_input" }).pipe(
                  Effect.andThen(publish({ _tag: "AgentWaiting", agent, chime: config.environment, spokenPrompt })),
                  Effect.asVoid
                )
              }
            ))
          ) {
            return yield* background("recordSpoken", deliveries.recordSpoken(agent.id, turnId))
          }
          if (wantsNow) yield* Effect.logInfo(`[milestone] ${agent.id}: not speaking over the user; offered instead`)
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
        // A defect in one milestone (a bug, a bad payload) is logged; the next one still runs.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logError(`[milestone] ${milestone._tag} ${milestone.threadId} failed`, cause)
        ),
        Effect.withSpan("GatewayHub.milestone", {
          attributes: { milestone: milestone._tag, threadId: milestone.threadId }
        })
      )

    /**
     * Runs a forever-loop of the hub in the hub's scope. If it ends or dies it is logged and
     * started again with a backoff (0.5 s doubling, at most 30 s), so the hub never goes deaf.
     */
    const supervise = <E>(label: string, loop: Effect.Effect<void, E>) =>
      Effect.forkScoped(
        loop.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logError(`[hub] ${label} stopped; restarting`, cause)
          ),
          Effect.andThen(Effect.logWarning(`[hub] ${label} ended; restarting`)),
          Effect.repeat(Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("30 seconds")]))
        )
      )

    // Forward T3 live milestones into GatewayEvents (waiting chimes, banners, spoken replies).
    yield* supervise("T3 milestone stream", Stream.runForEach(t3.milestones, handleMilestone))

    // A delivery that timed out, or was heard on another device: every app drops its banner.
    yield* supervise(
      "delivery notices",
      notices.notices.pipe(
        Stream.runForEach((notice) =>
          listAgents({ include: [notice.agentId] }).pipe(
            Effect.flatMap((agents) => {
              const agent = agents.find((a) => a.id === notice.agentId)
              return agent ? publish({ _tag: "AgentUpdated", agent }) : Effect.void
            }),
            Effect.catch((e) => Effect.logWarning(`[hub] delivery ${notice.outcome} update for ${notice.agentId} failed: ${e.reason}`)),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.logError("[hub] delivery notice failed", cause)
            ),
            Effect.withSpan("GatewayHub.deliveryResolved", { attributes: { outcome: notice.outcome } })
          )
        )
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
                // Nobody is connected: an OpenMic without a clientId cannot keep it on either.
                if (HashMap.size(yield* Ref.get(subscribersRef)) === 0) {
                  yield* Ref.update(handsFreeRef, HashMap.remove(LEGACY_CLIENT))
                }
              })
          )
          // Each subscriber gets its own bounded buffer, fed from the hub's feed at once. A slow
          // client loses audio chunks first (the utterance still starts and ends); one so far
          // behind that even control events do not fit is disconnected, and reconnects to a
          // fresh snapshot.
          const buffer = yield* Queue.bounded<GatewayEvent, GatewayUnavailable | Cause.Done>(SUBSCRIBER_QUEUE_CAPACITY)
          yield* Effect.forkScoped(
            Stream.fromSubscription(subscription).pipe(
              Stream.runForEach((event) =>
                Effect.gen(function*() {
                  if (event._tag === "UtteranceAudio") {
                    if (Queue.sizeUnsafe(buffer) < SUBSCRIBER_AUDIO_LIMIT) Queue.offerUnsafe(buffer, event)
                    return
                  }
                  if (Queue.offerUnsafe(buffer, event)) return
                  yield* Effect.logWarning(`[hub] a subscriber fell ${SUBSCRIBER_QUEUE_CAPACITY} events behind; disconnecting it`)
                  yield* Queue.fail(buffer, new GatewayUnavailable({ reason: "Event subscriber too slow" }))
                  return yield* Effect.interrupt
                })
              )
            )
          )
          const agents = yield* snapshotAgents().pipe(
            Effect.mapError((e) => new GatewayUnavailable({ reason: e.reason }))
          )
          return Stream.concat(
            Stream.succeed<GatewayEvent>({ _tag: "AgentsSnapshot", environment: config.environment, agents }),
            Stream.fromQueue(buffer)
          )
        })
      )

    const tooLongError = new SpeechError({
      stage: "stt",
      reason: `Recording too long (over ${MAX_SESSION_BYTES / 32_000 / 60} minutes); nothing was sent`
    })

    const failSession = (session: MicSession, error: SpeechError) =>
      Queue.fail(session.results, error).pipe(Effect.andThen(Effect.fail(error)))

    const closeMic = (sessionId: SessionId) =>
      Effect.gen(function*() {
        const taken = yield* Ref.modify(sessionsRef, (m) => [HashMap.get(m, sessionId), HashMap.remove(m, sessionId)])
        if (Option.isNone(taken)) {
          if ((yield* Ref.get(closedSessionsRef)).includes(sessionId)) return // CloseMic is idempotent
          // CloseMic overtook its OpenMic: OpenMic will close the session as soon as it opens it.
          const nowMs = yield* now
          yield* Ref.update(earlySessionsRef, (early) =>
            updateEarly(early, sessionId, nowMs, (s) => ({ ...s, closeRequested: true })))
          return yield* Effect.logDebug(`[hub] CloseMic arrived before OpenMic for ${sessionId}`)
        }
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
          // Audio (or the close) that overtook this OpenMic belongs to this capture.
          const early = yield* Ref.modify(earlySessionsRef, (m) => [HashMap.get(m, sessionId), HashMap.remove(m, sessionId)])
          const seed = Option.getOrElse(early, () => emptyEarly(0))
          const session: MicSession = {
            sessionId,
            focusAgentId,
            chunks: seed.chunks,
            byteLength: seed.byteLength,
            sampleRate: seed.sampleRate,
            results,
            epoch
          }
          // Opening, or adopting audio that arrived first, happens in one step so no frame is lost.
          if (seed.tooLong) {
            // Audio that overtook this OpenMic was already over the cap: fail the capture.
            yield* Ref.update(closedSessionsRef, (ids) => [sessionId, ...ids].slice(0, CLOSED_SESSION_MEMORY))
            yield* Queue.fail(results, tooLongError)
            return Stream.fromQueue(results)
          }
          const replaced = yield* Ref.modify(sessionsRef, (m) => [HashMap.get(m, sessionId), HashMap.set(m, sessionId, session)])
          // Re-opening a session id ends the earlier capture's result stream.
          if (Option.isSome(replaced)) yield* Queue.end(replaced.value.results)
          if (seed.closeRequested) {
            // The failure also reaches this stream through the results queue.
            yield* Effect.forkIn(
              closeMic(sessionId).pipe(Effect.catch((e) => Effect.logWarning(`[hub] early CloseMic failed: ${e.reason}`))),
              scope
            )
          }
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
          const appended = yield* Ref.modify(sessionsRef, (m): [boolean | MicSession, HashMap.HashMap<SessionId, MicSession>] => {
            const session = HashMap.get(m, sessionId)
            if (Option.isNone(session)) return [false, m]
            const s = session.value
            // Over the cap: the session is taken out here and failed below.
            if (s.byteLength + chunk.pcm16.byteLength > MAX_SESSION_BYTES) return [s, HashMap.remove(m, sessionId)]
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
          if (appended === true) return
          if (appended !== false) {
            yield* Ref.update(closedSessionsRef, (ids) => [sessionId, ...ids].slice(0, CLOSED_SESSION_MEMORY))
            yield* Effect.logWarning(`[hub] mic session ${sessionId} passed ${MAX_SESSION_BYTES} bytes; failing it`)
            return yield* failSession(appended, tooLongError)
          }
          if ((yield* Ref.get(closedSessionsRef)).includes(sessionId)) {
            // A frame that raced CloseMic: the capture is already being transcribed.
            return yield* Effect.logDebug(`[hub] dropped a late audio frame for closed session ${sessionId}`)
          }
          // A frame that overtook its OpenMic: keep it for that session (bounded, expires).
          const nowMs = yield* now
          yield* Ref.update(earlySessionsRef, (early) =>
            updateEarly(early, sessionId, nowMs, (s) =>
              s.tooLong || s.byteLength + chunk.pcm16.byteLength > MAX_SESSION_BYTES
                ? { ...s, chunks: Chunk.empty(), byteLength: 0, tooLong: true }
                : {
                  ...s,
                  chunks: Chunk.append(s.chunks, chunk.pcm16),
                  byteLength: s.byteLength + chunk.pcm16.byteLength,
                  sampleRate: s.byteLength === 0 ? chunk.sampleRate : s.sampleRate
                }))
        }),

      requestMore: (agentId) =>
        Effect.gen(function*() {
          const epoch = yield* bargeIn
          const agents = yield* listAgents(agentId ? { include: [agentId] } : undefined)
          const expanded = yield* host.expandLastMore(agentId, agents)
          // False when it did not play (a mic is open, or a barge-in since the tap): the app must
          // not be told the detail was spoken.
          return yield* speakIfCurrent(epoch, expanded)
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
            const spoken = yield* speakIfCurrent(epoch, { speaker: "agent", agent, narration, receipt: null })
            // A barge-in since the tap stopped it from playing: it stays unheard.
            if (!spoken) return false
            yield* Effect.forkIn(deliveries.markHeard(pending), scope)
            // Now that it was heard, a following unfocused "more" expands this agent's turn.
            const runId = pending.turnId.startsWith("run:") ? pending.turnId.slice(4) : undefined
            yield* background(
              "mark spoken for more",
              Effect.asVoid(host.summarizeAgent(agent, runId, { markSpoken: true }))
            )
            return true
          }
          const narration = yield* host.summarizeAgent(agent)
          return yield* speakIfCurrent(epoch, { speaker: "agent", agent, narration, receipt: null })
        }).pipe(Effect.withSpan("GatewayHub.hearWaiting", { attributes: { agentId } })),

      interruptActive: ({ agentId, interruptThread }) =>
        Effect.gen(function*() {
          // Epoch first (see bargeIn), so nothing about to start slips past the stop.
          yield* Ref.update(voiceEpochRef, (n) => n + 1)
          const stoppedAudio = yield* stopPlayback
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
