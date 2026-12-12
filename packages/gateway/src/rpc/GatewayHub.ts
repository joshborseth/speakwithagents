import {
  ActionReceipt,
  Agent,
  type AgentId,
  AgentNotFound,
  type Attention,
  type AudioChunk,
  type GatewayEvent,
  GatewayUnavailable,
  HOST_PERSONA,
  type PeerAgent,
  type Presence,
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
  Duration,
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
import { AgentBriefs } from "../agents/AgentBriefs.ts"
import { selectAgentThreads, toAgentView } from "../agents/AgentView.ts"
import { PersonaRegistry } from "../agents/PersonaRegistry.ts"
import { type PendingDelivery } from "../cluster/AgentThread.ts"
import { DeliveryNotices } from "../cluster/DeliveryNotices.ts"
import { TurnDeliveries } from "../cluster/TurnDeliveries.ts"
import { GatewayConfig } from "../config/GatewayConfig.ts"
import { type SpeechEntry, SpeechJournal } from "../eventlog/SpeechJournal.ts"
import { Stt } from "../speech/Stt.ts"
import { Tts } from "../speech/Tts.ts"
import { type AddressDecision, type AddressInput, decideAddress } from "../t3/Addressing.ts"
import { approvalSentence, pendingDetailAttachment } from "../t3/ApprovalDescription.ts"
import {
  type AddressedVia,
  HOST_THREAD_TITLE,
  HostRouter,
  type HostRouteResult,
  type NeedsInputLine,
  sanitizeForSpeech,
  type SpokenNarration
} from "../t3/HostRouter.ts"
import { T3Client, type T3MilestoneEvent, type T3ThreadSummary } from "../t3/T3Client.ts"
import {
  type AnnouncementKind,
  announcementText,
  CATCH_UP_THRESHOLD,
  type CatchUpItem,
  catchUpSentence,
  catchUpState,
  effectivePresence,
  floorState,
  orderAnnouncements,
  presenceAllows
} from "./Announcements.ts"
import { nextId } from "./Ids.ts"
import {
  claimCapture,
  type HandledCapture,
  type IgnoredReason,
  ignoredReasonOf,
  recentSpokenTexts,
  SPOKEN_MEMORY,
  type SpokenLine,
  wordCountOf
} from "./VoiceGuards.ts"

/**
 * The addressing rule the hub applies to every transcript (`decideAddress`). A reference so a
 * test can pin the decision without depending on the rule's details.
 */
export const AddressDecider = Context.Reference<(input: AddressInput) => AddressDecision>("swa/AddressDecider", {
  defaultValue: () => decideAddress
})

interface MicSession {
  readonly sessionId: SessionId
  readonly focusAgentId: AgentId | null
  readonly chunks: Chunk.Chunk<Uint8Array>
  readonly byteLength: number
  readonly sampleRate: number
  readonly results: Queue.Queue<SttResult, SpeechError | Cause.Done>
  /** Who sent it, for the duplicate guard (two devices hearing one utterance). */
  readonly clientId: string
  readonly openedAtMs: number
  /** How sure the app is that this is meant for the agents (absent: `direct`). */
  readonly attention: Attention
  /** Whether this gateway answers for the orchestrator. */
  readonly primary: boolean
  readonly peers: ReadonlyArray<PeerAgent>
  /** The lines that were still playing when the capture opened (the echo guard's fragments). */
  readonly playingAtOpen: ReadonlyArray<string>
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
 * answer the user asked for may; an unprompted update may not).
 */
interface SpeakGate {
  readonly epoch: number
  readonly overPlayback: boolean
  /** Events that belong to this line (an agent update): published only if it starts, just before it. */
  readonly announce?: Effect.Effect<void> | undefined
  /** Nobody asked for it (an agent speaking up, a catch-up): `UtteranceStarted.unprompted`. */
  readonly unprompted?: boolean | undefined
  /** A second play of a line a false barge-in cut off; it is not replayed again. */
  readonly replayed?: boolean | undefined
  /**
   * The presences the line may start in, checked with the rest of the gate at the moment it
   * would start: going quiet, or the last client leaving, stops a held update about to play.
   */
  readonly allowedIn?: ((presence: Presence) => boolean) | undefined
  /** The line is this agent's own needs-input line for this request (see `RouteContext`). */
  readonly needsInput?: NeedsInputLine | undefined
  /**
   * The caller marks something heard when the line plays: `speak` waits for its first audio
   * chunk and reports false when the TTS produced none.
   */
  readonly awaitAudio?: boolean | undefined
}

/**
 * The last line started, when it was an agent's own needs-input line: a bare answer counts for
 * it only from a capture that opened while it played or within `NEEDS_INPUT_WINDOW_MS` after.
 */
interface LastNeedsInput {
  readonly line: NeedsInputLine
  readonly utteranceId: string
  readonly startedAtMs: number
  /** How far its audio reaches on the client (estimated, like `spokenRef`). */
  readonly endsAtMs: number
  /** At least its first audio chunk went out: the user can have heard it. */
  readonly heard: boolean
}

/** A message the user spoke to an agent; its reply is spoken when that run settles. */
interface AwaitedReply {
  readonly runId: string
  readonly sinceMs: number
  /** The voice epoch of the utterance; after a later barge-in the reply is held, not spoken. */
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

/** An unprompted update waiting for the floor (its durable copy is the `TurnDeliveries` pending turn). */
interface HeldUpdate {
  readonly agentId: AgentId
  readonly turnId: string
  readonly kind: AnnouncementKind
  readonly offeredAtMs: number
}

/** The utterance playing (or last played), so a false barge-in can play it again. */
interface PlayedUtterance {
  readonly id: string
  readonly utterance: Utterance
  readonly unprompted: boolean
  readonly replayed: boolean
  readonly needsInput: NeedsInputLine | undefined
  /** The gateway is still streaming its audio. */
  readonly streaming: boolean
  readonly endsAtMs: number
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
/** At most this many unprompted updates wait for the floor (one per agent; the oldest go first). */
const HELD_MEMORY = 64
/** A line that ended at most this long before a capture opened still counts as playing (client playback lags the estimate). */
const PLAYING_AT_OPEN_GRACE_MS = 300
/**
 * A bare answer counts for an agent's needs-input line from a capture that opened at most this
 * long after the line ended (the app's follow-up window is 8 s; the rest is slack).
 */
export const NEEDS_INPUT_WINDOW_MS = 12_000
/** After a line the TTS produced no audio for, held updates wait this long, doubling per failure up to the max. */
const TTS_RETRY_MS = 2_000
const TTS_RETRY_MAX_MS = 60_000
/** `OpenMic` from apps that do not send a `clientId`. */
const LEGACY_CLIENT = "(open-mic)"
const HOST_TITLE = "Routes you to the right agent"
/** Said when words the app was told were handled get no other answer (so it never waits on silence). */
const NOT_CAUGHT = "Sorry, I didn't catch that."
/** Said when answering words the app was told were handled failed. */
const ANSWER_FAILED = "Sorry, that didn't work. Try again in a moment."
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
    readonly attention?: Attention | undefined
    readonly primary?: boolean | undefined
    readonly peers?: ReadonlyArray<PeerAgent> | undefined
  }) => Effect.Effect<Stream.Stream<SttResult, SpeechError>, SpeechError>
  readonly pushAudio: (sessionId: SessionId, chunk: AudioChunk) => Effect.Effect<void, SpeechError>
  readonly closeMic: (sessionId: SessionId) => Effect.Effect<void, SpeechError>
  /** Typed text (or a test driver): always addressed (`direct`). */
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
  /** Sets one client's presence; returns the effective (most present subscribed client) presence. */
  readonly setPresence: (clientId: string, presence: Presence) => Effect.Effect<Presence>
  /**
   * Old apps: `true` is `live`; `false` holds every update (as `muted`: an old push-to-talk app
   * is never spoken to unasked and hears held updates through `HearWaiting`). Returns whether
   * the effective presence is `live`.
   */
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
const withoutUnheard = (agent: Agent) => {
  const { unheardSummary: _, ...rest } = agent
  return new Agent(rest)
}

const plainNarration = (text: string): SpokenNarration => ({
  shortSpoken: text,
  fullSpoken: text,
  canExpandMore: false,
  attachments: []
})

/** What an agent that needs the user needs, as one sentence for the catch-up. */
const needSentence = (agent: Agent): string => {
  const pending = agent.pending
  const name = agent.persona.name
  if (!pending) return `${name} needs you.`
  if (pending.kind !== "approval") return `${name} has a question.`
  return pending.summary && pending.summary !== PLACEHOLDER_SUMMARY
    ? sanitizeForSpeech(approvalSentence(name, pending.summary)).shortSpoken
    : `${name} needs your approval.`
}

export const GatewayHubLive: Layer.Layer<
  GatewayHub,
  never,
  | GatewayConfig
  | T3Client
  | HostRouter
  | PersonaRegistry
  | AgentBriefs
  | Stt
  | Tts
  | TurnDeliveries
  | DeliveryNotices
  | SpeechJournal
> = Layer.effect(
  GatewayHub,
  Effect.gen(function*() {
    const config = yield* GatewayConfig
    const t3 = yield* T3Client
    const host = yield* HostRouter
    const personas = yield* PersonaRegistry
    const briefs = yield* AgentBriefs
    const stt = yield* Stt
    const tts = yield* Tts
    const deliveries = yield* TurnDeliveries
    const journal = yield* SpeechJournal
    const notices = yield* DeliveryNotices
    const decide = yield* AddressDecider

    const scope = yield* Effect.scope
    const pubsub = yield* PubSub.unbounded<GatewayEvent>()
    /** The utterance being spoken; replacing or clearing it interrupts the previous one. */
    const playback = yield* FiberHandle.make<void, never>()
    /** Serializes starting an utterance, so the previous one has ended before the next starts. */
    const playbackLock = yield* Semaphore.make(1)
    /** Bumped on every barge-in; a reply computed before the latest barge-in is not spoken. */
    const voiceEpochRef = yield* Ref.make(0)
    const sessionsRef = yield* Ref.make(HashMap.empty<SessionId, MicSession>())
    /** Closed captures still being transcribed and decided: nothing unprompted starts meanwhile. */
    const decidingRef = yield* Ref.make(0)
    /** Utterances being answered (routing, then starting the reply). */
    const answeringRef = yield* Ref.make(0)
    const lastCaptureClosedRef = yield* Ref.make(0)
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
    /** Presence per client id (`LEGACY_CLIENT` for an old app's `OpenMic`). */
    const presenceRef = yield* Ref.make(HashMap.empty<string, Presence>())
    /** Open `SubscribeEvents` streams per client id. */
    const subscribersRef = yield* Ref.make(HashMap.empty<string, number>())
    /** What this gateway said lately and when its audio ends: the echo guard's input. */
    const spokenRef = yield* Ref.make<ReadonlyArray<SpokenLine & { readonly id: string }>>([])
    const playingRef = yield* Ref.make<PlayedUtterance | null>(null)
    /** The line the latest capture cut off, until that capture is decided. */
    const cutRef = yield* Ref.make<{ readonly sessionId: SessionId; readonly played: PlayedUtterance } | null>(null)
    /** A line a false barge-in cut off, to play again once the floor is free. */
    const replayRef = yield* Ref.make<PlayedUtterance | null>(null)
    /** Captures that were answered, so another device's copy of the same utterance is left alone. */
    const handledCapturesRef = yield* Ref.make<ReadonlyArray<HandledCapture>>([])
    /** Unprompted updates waiting for the floor, one per agent. */
    const heldRef = yield* Ref.make<ReadonlyArray<HeldUpdate>>([])
    /**
     * Turns that were held when the user came back (from muted or no client): they are all
     * caught up on, whatever the presence filters.
     */
    const returningRef = yield* Ref.make<ReadonlyArray<string>>([])
    const drainLock = yield* Semaphore.make(1)
    const wakeup = yield* FiberHandle.make<void, never>()
    /** The last line started was an agent's own needs-input line: which, and when it played. */
    const lastNeedsInputRef = yield* Ref.make<LastNeedsInput | null>(null)
    /** Lines in a row the TTS produced no audio for, and when held updates may be tried again. */
    const ttsBackoffRef = yield* Ref.make({ failures: 0, retryAtMs: 0 })

    const now = Clock.currentTimeMillis
    /**
     * One holder's share of a counter (`decidingRef`, `answeringRef`): taken and given back at
     * most once each, and never lost to an interruption, so the announcer cannot wait forever.
     */
    const share = (counter: Ref.Ref<number>) => {
      let held = false
      return {
        take: Effect.uninterruptible(Effect.suspend(() => {
          if (held) return Effect.void
          held = true
          return Ref.update(counter, (n) => n + 1)
        })),
        give: Effect.uninterruptible(Effect.suspend(() => {
          if (!held) return Effect.void
          held = false
          return Ref.update(counter, (n) => n - 1)
        }))
      }
    }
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
    const orchestratorNames = config.orchestratorAliases

    // ---------------------------------------------------------------------------------------
    // Presence

    const presenceNow = Effect.gen(function*() {
      const subscribed = yield* Ref.get(subscribersRef)
      const presence = yield* Ref.get(presenceRef)
      const legacy = HashMap.get(presence, LEGACY_CLIENT)
      return effectivePresence(
        HashMap.keys(subscribed),
        (id) => Option.getOrUndefined(HashMap.get(presence, id)),
        Option.isSome(legacy) ? [legacy.value] : []
      )
    })

    /**
     * Applies a change to clients or their presence. Coming back from `muted` (or from no client
     * at all) with updates held makes the next drain a catch-up of all of them. Going `muted`
     * (quiet, or the microphone off) stops waiting on replies the user asked for before: they are
     * held like any update and caught up on when the user is back.
     */
    const changePresence = (change: Effect.Effect<void>) =>
      Effect.gen(function*() {
        const before = yield* presenceNow
        yield* change
        const after = yield* presenceNow
        if (before !== after) {
          yield* Effect.logInfo(`[hub] presence ${before} -> ${after}`)
          if (before === "muted") yield* Ref.set(returningRef, (yield* Ref.get(heldRef)).map((h) => h.turnId))
          // A thread still being routed to keeps its slot: the routing in flight settles it.
          if (after === "muted") yield* Ref.update(awaitingRef, HashMap.filter((a) => a.routing !== undefined))
          yield* kick
        }
        return after
      })

    /** Someone is connected and every connected app is `muted`: nothing may sound unasked. */
    const quietNow = Effect.gen(function*() {
      if (HashMap.size(yield* Ref.get(subscribersRef)) === 0) return false
      return (yield* presenceNow) === "muted"
    })

    const setPresence = (clientId: string, presence: Presence) =>
      Effect.gen(function*() {
        const before = Option.getOrUndefined(HashMap.get(yield* Ref.get(presenceRef), clientId))
        if (before !== undefined && before !== presence) yield* forgetNeedsInputOnPresence(presence)
        return yield* changePresence(Ref.update(presenceRef, HashMap.set(clientId, presence)))
      })

    /**
     * A client's presence changed (quiet, unmuted, the mic off or on): a needs-input line said
     * before is no longer what a bare "yeah" answers. The one exception is an app waking for
     * that very line while it plays (it wakes when a reply starts): that line still counts.
     */
    const forgetNeedsInputOnPresence = (presence: Presence) =>
      Effect.gen(function*() {
        const last = yield* Ref.get(lastNeedsInputRef)
        if (last === null) return
        const playing = yield* Ref.get(playingRef)
        const stillPlaying = playing?.id === last.utteranceId &&
          (playing.streaming || last.endsAtMs + PLAYING_AT_OPEN_GRACE_MS > (yield* now))
        if (presence !== "muted" && stillPlaying) return
        yield* Ref.update(lastNeedsInputRef, (l) => (l?.utteranceId === last.utteranceId ? null : l))
      })

    const setHandsFree = (clientId: string, enabled: boolean) =>
      Effect.map(setPresence(clientId, enabled ? "live" : "muted"), (p) => p === "live")

    // ---------------------------------------------------------------------------------------
    // Agents

    const listAgents = (options?: {
      readonly include?: ReadonlyArray<AgentId>
      /** False: names and status only, never waiting on a brief (the addressing step). */
      readonly briefs?: boolean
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
        const [{ personas: assigned, renamed }, briefed] = yield* Effect.all([
          personas.assignReporting(selected.map((t) => t.threadId)),
          options?.briefs === false ? Effect.succeed(new Map()) : briefs.forThreads(selected)
        ], { concurrency: 2 })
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
          return persona ? [toAgentView(t, config.environment, persona, briefed.get(t.threadId))] : []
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

    // ---------------------------------------------------------------------------------------
    // Playback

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

    /** The user is talking: a capture is open, or a closed one is still being decided. */
    const floorTaken = Effect.gen(function*() {
      if (HashMap.size(yield* Ref.get(sessionsRef)) > 0) return true
      return (yield* Ref.get(decidingRef)) > 0
    })

    /**
     * Still true at the moment an utterance would start: same voice epoch, the user is not
     * talking, and (for a held update) presence still allows it.
     */
    const gateHolds = (gate: SpeakGate) =>
      Effect.gen(function*() {
        if (yield* floorTaken) return false
        if ((yield* Ref.get(voiceEpochRef)) !== gate.epoch) return false
        return gate.allowedIn === undefined || gate.allowedIn(yield* presenceNow)
      })

    /** A line got audio: the TTS works, held updates go out as usual. */
    const ttsWorked = Ref.set(ttsBackoffRef, { failures: 0, retryAtMs: 0 })
    /** A line got no audio: held updates wait, longer after each failure in a row. */
    const ttsFailed = Effect.gen(function*() {
      const nowMs = yield* now
      const { failures } = yield* Ref.updateAndGet(ttsBackoffRef, (b) => ({
        failures: b.failures + 1,
        retryAtMs: nowMs + Math.min(TTS_RETRY_MS * 2 ** b.failures, TTS_RETRY_MAX_MS)
      }))
      yield* Effect.logWarning(`[tts] a line produced no audio (${failures} in a row); held updates wait`)
    })

    /** Records how far the audio of the line `id` reaches on the client. */
    const extendSpoken = (id: string, endsAtMs: number) =>
      Effect.andThen(
        Ref.update(spokenRef, (lines) => lines.map((l) => (l.id === id ? { ...l, endsAtMs } : l))),
        Effect.andThen(
          Ref.update(playingRef, (p) => (p?.id === id ? { ...p, endsAtMs } : p)),
          Ref.update(lastNeedsInputRef, (l) => (l?.utteranceId === id ? { ...l, endsAtMs } : l))
        )
      )

    /**
     * Speaks one utterance if `gate` still holds when it would start; true if it started.
     *
     * The decision and the start are one step: the gate is checked again inside the playback
     * lock after the previous utterance has stopped (which can take as long as its TTS stream
     * takes to end), and once more as the first thing the playback fiber does, immediately before
     * `UtteranceStarted`. `bargeIn` moves the epoch before it stops playback, and `openMic`
     * registers its capture before it stops playback, so a fiber that starts after either always
     * sees it. `UtteranceStarted` and the TTS stream run inside the playback fiber, so an
     * interrupt can never leave a started utterance without `UtteranceEnded`.
     *
     * With `gate.awaitAudio` it also waits for the first audio chunk, and is false when the TTS
     * produced none: the caller must not count the line as heard.
     */
    const speak = Effect.fn("GatewayHub.speak")(function*(utterance: Utterance, gate: SpeakGate) {
      const isAgent = utterance.speaker === "agent" && utterance.agent !== null
      const persona = isAgent && utterance.agent ? utterance.agent.persona : HOST_PERSONA
      const agentName = isAgent ? persona.name : config.orchestratorName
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
        agentName,
        threadTitle,
        environment: config.environment,
        colorHex: persona.colorHex,
        accentHex: persona.accentHex,
        movement: persona.movement,
        text: narration.shortSpoken,
        canExpandMore: narration.canExpandMore,
        attachments: narration.attachments,
        ...(gate.unprompted ? { unprompted: true } : {})
      }

      // The client plays in real time, so the line lasts as long as its audio, from its start.
      let audioMs = 0
      /** True once the first audio chunk went out; false if the line ended (or never started) without one. */
      const audible = yield* Deferred.make<boolean>()
      const audio = tts.synthesize({ voice: persona.kokoroVoice, lang: persona.lang, text: narration.shortSpoken }).pipe(
        Stream.tap((chunk) =>
          chunk.seq === 0
            ? Effect.flatMap(now, (t) => Effect.annotateCurrentSpan({ "tts.firstChunkMs": t - at }))
            : Effect.void
        ),
        Stream.runForEach((chunk) =>
          Effect.gen(function*() {
            const first = audioMs === 0
            audioMs += (chunk.pcm16.byteLength / 2 / chunk.sampleRate) * 1000
            yield* extendSpoken(utteranceId, at + audioMs)
            yield* publish({ _tag: "UtteranceAudio", utteranceId, chunk })
            if (first && audioMs > 0) {
              // Its first audio reached the client: a needs-input line now counts as heard.
              yield* Ref.update(lastNeedsInputRef, (l) => (l?.utteranceId === utteranceId ? { ...l, heard: true } : l))
              yield* Deferred.succeed(audible, true)
              yield* ttsWorked
            }
          })
        ),
        Effect.catch((e) => Effect.logWarning(`[tts] ${e.reason}`)),
        // Ended (not cut off) with no audio at all: the TTS failed for this line.
        Effect.andThen(Effect.suspend(() => (audioMs === 0 && narration.shortSpoken.trim() !== "" ? ttsFailed : Effect.void))),
        Effect.withSpan("GatewayHub.playback", { attributes: { utteranceId, voice: persona.kokoroVoice } })
      )

      const begin = Effect.gen(function*() {
        yield* Ref.update(spokenRef, (lines) =>
          [...lines, { id: utteranceId, text: narration.shortSpoken, startedAtMs: at, endsAtMs: at }].slice(-SPOKEN_MEMORY))
        yield* Ref.set(playingRef, {
          id: utteranceId,
          utterance,
          unprompted: gate.unprompted === true,
          replayed: gate.replayed === true,
          needsInput: gate.needsInput,
          streaming: true,
          endsAtMs: at
        })
        yield* Ref.set(
          lastNeedsInputRef,
          gate.needsInput ? { line: gate.needsInput, utteranceId, startedAtMs: at, endsAtMs: at, heard: false } : null
        )
      })
      // Cut off: the client stopped it now. Either way the floor may have freed up.
      const finish = Effect.gen(function*() {
        yield* Ref.update(playingRef, (p) => (p?.id === utteranceId ? { ...p, streaming: false } : p))
        yield* kick
      })

      const startedPlaying = yield* playbackLock.withPermits(1)(
        Effect.gen(function*() {
          const previous = yield* FiberHandle.get(playback)
          // An unprompted line never cuts into something already playing.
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
                yield* begin
                yield* publish(started).pipe(
                  Effect.andThen(
                    restore(audio).pipe(Effect.onInterrupt(() => Effect.flatMap(now, (t) => extendSpoken(utteranceId, Math.min(t, at + audioMs)))))
                  ),
                  Effect.ensuring(publish({ _tag: "UtteranceEnded", utteranceId }).pipe(Effect.andThen(finish)))
                )
              }).pipe(Effect.ensuring(Deferred.succeed(audible, false)))
            )
          )
          // A fiber cleared by a barge-in before it ran never decides: it did not start.
          return yield* Effect.raceFirst(Deferred.await(decided), Effect.as(Fiber.await(fiber), false))
        })
      )
      yield* Effect.annotateCurrentSpan({ started: startedPlaying })
      if (!startedPlaying) {
        yield* Effect.logDebug(`[hub] ${utterance.speaker} line not started: the user barged in or is talking`)
        return false
      }
      if (gate.awaitAudio === true && !(yield* Deferred.await(audible))) {
        yield* Effect.annotateCurrentSpan({ audible: false })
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
    const speakIfCurrent = (epoch: number, utterance: Utterance, extra: Partial<SpeakGate> = {}) =>
      Effect.gen(function*() {
        if ((yield* Ref.get(voiceEpochRef)) !== epoch) {
          yield* Effect.logDebug("[hub] reply not spoken: the user barged in after asking")
          return false
        }
        return yield* speak(utterance, { ...extra, epoch, overPlayback: true })
      })

    /**
     * The needs-input line of an agent's pending request (for `RouteContext`), if it has one;
     * for a question request, with the question it asks now (unknown if T3 cannot say).
     */
    const needsInputOf = (agent: Agent): Effect.Effect<NeedsInputLine | undefined> =>
      Effect.gen(function*() {
        const pending = agent.pending
        if (!pending) return undefined
        if (pending.kind !== "user_input") return { agentId: agent.id, requestId: pending.requestId }
        const current = yield* t3.currentQuestion({ threadId: agent.id, requestId: pending.requestId }).pipe(
          Effect.catch((e) =>
            Effect.logDebug(`[hub] could not read ${agent.id}'s question: ${e.reason}`).pipe(Effect.as(null))
          )
        )
        return { agentId: agent.id, requestId: pending.requestId, questionId: current?.questionId }
      })

    /**
     * The needs-input context for a capture that opened at `openedAtMs`: only while that line
     * played or within `NEEDS_INPUT_WINDOW_MS` after it ended. An older line is not an answer's
     * context (the user may have walked away, muted, and come back an hour later).
     */
    const needsInputFor = (openedAtMs: number) =>
      Effect.map(Ref.get(lastNeedsInputRef), (last) => {
        if (last === null) return null
        if (openedAtMs < last.startedAtMs || openedAtMs > last.endsAtMs + NEEDS_INPUT_WINDOW_MS) return null
        return { ...last.line, heard: last.heard }
      })

    /** The agent's request was answered or went away: it is no longer a bare answer's context. */
    const clearNeedsInput = (agentId: AgentId, requestId?: string) =>
      Ref.update(lastNeedsInputRef, (l) =>
        l !== null && l.line.agentId === agentId && (requestId === undefined || l.line.requestId === requestId) ? null : l)

    // ---------------------------------------------------------------------------------------
    // The announcer: unprompted updates wait for the floor

    /** Looks again whether held updates can be spoken (in the background; never blocks the caller). */
    const kick: Effect.Effect<void> = Effect.suspend(() =>
      Effect.asVoid(
        Effect.forkIn(
          drain.pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError("[announcer] drain failed", cause)
            )
          ),
          scope
        )
      )
    )

    const scheduleWake = (atMs: number) =>
      Effect.flatMap(now, (nowMs) =>
        FiberHandle.run(wakeup, Effect.sleep(Duration.millis(Math.max(1, atMs - nowMs))).pipe(Effect.andThen(kick))))

    const floorNow = Effect.gen(function*() {
      const playing = yield* Ref.get(playingRef)
      const streaming = Option.isSome(yield* FiberHandle.get(playback)) && playing?.streaming === true
      const lines = yield* Ref.get(spokenRef)
      return floorState({
        captureOpen: yield* floorTaken,
        answering: (yield* Ref.get(answeringRef)) > 0,
        streaming,
        speechEndsAtMs: lines.reduce((m, l) => Math.max(m, l.endsAtMs), 0),
        lastCaptureClosedAtMs: yield* Ref.get(lastCaptureClosedRef),
        nowMs: yield* now,
        gapMs: config.announceGapMs
      })
    })

    const unhold = (agentId: AgentId, turnId?: string) =>
      Ref.update(heldRef, (held) => held.filter((h) => !(h.agentId === agentId && (turnId === undefined || h.turnId === turnId))))

    const hold = (update: HeldUpdate) =>
      Ref.update(heldRef, (held) => [...held.filter((h) => h.agentId !== update.agentId), update].slice(-HELD_MEMORY)).pipe(
        Effect.andThen(kick)
      )

    /** A pending delivery as a line the agent speaks. */
    const deliveryNarration = (pending: PendingDelivery, text: string): SpokenNarration => ({
      shortSpoken: text,
      fullSpoken: text,
      canExpandMore: pending.canExpandMore,
      attachments: pending.attachments
    })

    /** The turn was heard: never offered again; "more" now expands this agent's turn. */
    const markSpoken = (agent: Agent, pending: PendingDelivery) =>
      Effect.gen(function*() {
        yield* unhold(agent.id, pending.turnId)
        yield* background("recordSpoken", deliveries.recordSpoken(agent.id, pending.turnId))
        if (pending.kind === "run_settled") {
          const runId = pending.turnId.startsWith("run:") ? pending.turnId.slice(4) : undefined
          yield* background("mark spoken for more", Effect.asVoid(host.summarizeAgent(agent, runId, { markSpoken: true })))
        }
      })

    /** One orchestrator line for several updates (`intro` says why), then each counts as heard. */
    const speakCatchUp = (
      items: ReadonlyArray<{ readonly agent: Agent; readonly pending: PendingDelivery }>,
      gate: SpeakGate,
      intro?: string
    ) =>
      Effect.gen(function*() {
        const catchUp: ReadonlyArray<CatchUpItem> = items.map(({ agent, pending }) => ({
          name: agent.persona.name,
          state: catchUpState(pending.kind, agent.status),
          need: pending.kind === "needs_input" ? needSentence(agent) : undefined
        }))
        const text = catchUpSentence(catchUp, intro)
        const spoken = yield* speak(
          { speaker: "host", agent: null, narration: plainNarration(text), receipt: null },
          {
            ...gate,
            awaitAudio: true,
            announce: Effect.forEach(items, ({ agent }) => publish({ _tag: "AgentUpdated", agent: withoutUnheard(agent) }), {
              discard: true
            })
          }
        )
        if (spoken) yield* Effect.forEach(items, ({ agent, pending }) => markSpoken(agent, pending), { discard: true })
        return spoken
      })

    /** Every held update that is still pending, with its agent; stale ones are dropped. */
    const liveHeld = (held: ReadonlyArray<HeldUpdate>) =>
      Effect.gen(function*() {
        const agents = yield* listAgents({ include: held.map((h) => h.agentId) })
        const checked = yield* Effect.forEach(held, (h) =>
          deliveries.pending(h.agentId).pipe(
            Effect.map((pending) => {
              const agent = agents.find((a) => a.id === h.agentId)
              return pending?.turnId === h.turnId && agent ? { held: h, agent, pending } : null
            }),
            Effect.catch((e) =>
              Effect.logWarning(`[announcer] pending lookup failed for ${h.agentId}: ${e.reason}`).pipe(Effect.as(undefined))
            )
          ), { concurrency: 8 })
        // Heard elsewhere, answered, superseded or expired: no longer held.
        const stale = held.filter((_, i) => checked[i] === null)
        if (stale.length > 0) {
          yield* Ref.update(heldRef, (list) => list.filter((h) => !stale.some((s) => s.turnId === h.turnId && s.agentId === h.agentId)))
        }
        return checked.flatMap((c) => (c ? [c] : []))
      })

    /**
     * Speaks what is waiting, if the floor is free and presence allows: first a line a false
     * barge-in cut off, then held updates. One or two go out one at a time, each in its agent's
     * own voice (the next when this one has played); three or more become one orchestrator
     * catch-up. Coming back from mute catches up on everything held, focus or not.
     */
    const drain: Effect.Effect<void, SpeechError> = drainLock.withPermits(1)(
      Effect.gen(function*() {
        const floor = yield* floorNow
        if (floor._tag === "Wait") {
          if (floor.untilMs !== null) yield* scheduleWake(floor.untilMs)
          return
        }
        const presence = yield* presenceNow
        if (presence === "muted") return
        // The TTS produced nothing lately: wait before trying again, so a dead TTS does not spin.
        const { retryAtMs } = yield* Ref.get(ttsBackoffRef)
        if ((yield* now) < retryAtMs) {
          yield* scheduleWake(retryAtMs)
          return
        }
        const epoch = yield* Ref.get(voiceEpochRef)

        const replay = yield* Ref.getAndSet(replayRef, null)
        if (replay) {
          yield* Effect.logInfo("[announcer] playing a line again: the capture that cut it off was not for the agents")
          yield* speak(replay.utterance, {
            epoch,
            overPlayback: false,
            unprompted: replay.unprompted,
            replayed: true,
            needsInput: replay.needsInput,
            allowedIn: (p) => p !== "muted"
          })
          return
        }

        const held = yield* Ref.get(heldRef)
        // Turns no longer held (spoken, heard, withdrawn) leave the catch-up set.
        const back = yield* Ref.updateAndGet(returningRef, (ids) => ids.filter((id) => held.some((h) => h.turnId === id)))
        const candidates = held.filter((h) => presenceAllows(presence, h.kind) || back.includes(h.turnId))
        if (candidates.length === 0) return
        const live = yield* liveHeld(candidates)
        if (live.length === 0) return
        const returning = live.some((l) => back.includes(l.held.turnId))
        const ordered = orderAnnouncements(live.map((l) => ({ ...l, kind: l.held.kind, offeredAtMs: l.held.offeredAtMs })))
        yield* Effect.annotateCurrentSpan({ deliverable: ordered.length, presence, returning })
        // Presence is looked at again the moment the line would start (it may change meanwhile).
        const allowedIn = (items: ReadonlyArray<(typeof ordered)[number]>) => (p: Presence) =>
          items.every((l) => presenceAllows(p, l.held.kind) || (p !== "muted" && back.includes(l.held.turnId)))

        if (ordered.length >= CATCH_UP_THRESHOLD) {
          yield* Effect.logInfo(`[announcer] catching up on ${ordered.length} updates`)
          yield* speakCatchUp(
            ordered,
            { epoch, overPlayback: false, unprompted: true, allowedIn: allowedIn(ordered) },
            returning ? "While you were away" : undefined
          )
          return
        }
        const first = ordered[0]!
        const text = announcementText(first.agent.persona.name, first.held.kind, first.pending.spokenText)
        const spoken = yield* speak(
          { speaker: "agent", agent: first.agent, narration: deliveryNarration(first.pending, text), receipt: null },
          {
            epoch,
            overPlayback: false,
            unprompted: true,
            awaitAudio: true,
            allowedIn: allowedIn([first]),
            needsInput: first.held.kind === "needs_input" ? yield* needsInputOf(first.agent) : undefined,
            announce: Effect.asVoid(publish({ _tag: "AgentUpdated", agent: withoutUnheard(first.agent) }))
          }
        )
        if (spoken) yield* markSpoken(first.agent, first.pending)
      })
    ).pipe(Effect.withSpan("GatewayHub.announce"))

    /** "Catch me up": everything waiting to be heard, as one orchestrator line; `fallback` when nothing is. */
    const catchUpOnRequest = (epoch: number, fallback: Utterance) =>
      Effect.gen(function*() {
        const agents = yield* listAgents()
        const pending = yield* Effect.forEach(agents, (agent) =>
          deliveries.pending(agent.id).pipe(
            Effect.map((p): ReadonlyArray<{ readonly agent: Agent; readonly pending: PendingDelivery }> =>
              p ? [{ agent, pending: p }] : []
            ),
            Effect.catch((e) =>
              Effect.logWarning(`[hub] pending delivery lookup failed for ${agent.id}: ${e.reason}`).pipe(Effect.as([]))
            )
          ), { concurrency: 8 })
        const items = orderAnnouncements(pending.flat().map((p) => ({ ...p, kind: p.pending.kind, offeredAtMs: p.pending.offeredAtMs })))
        if (items.length === 0) return yield* speakIfCurrent(epoch, fallback)
        if ((yield* Ref.get(voiceEpochRef)) !== epoch) return false
        return yield* speakCatchUp(items, { epoch, overPlayback: true })
      })

    // ---------------------------------------------------------------------------------------
    // Answering the user

    /**
     * May an awaited reply be spoken right now? Never while the user is talking, never after a
     * barge-in since the milestone began (`startEpoch`) or since the user asked (`awaitedEpoch`).
     */
    const maySpeakAwaited = (startEpoch: number, awaitedEpoch: number) =>
      Effect.gen(function*() {
        if (yield* floorTaken) return false
        const epoch = yield* Ref.get(voiceEpochRef)
        return epoch === startEpoch && awaitedEpoch === epoch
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

    /**
     * Speaks the reply, and does what only the hub can do when it was asked for by voice
     * (presence, the transcript on screen, a catch-up); false if nothing was spoken. A reply that
     * is an agent asking something (`needsInput`) makes a bare answer right after it count.
     */
    const fulfil = (epoch: number, routed: Utterance) =>
      Effect.gen(function*() {
        const request = routed.request
        const gate: Partial<SpeakGate> = routed.needsInput ? { needsInput: routed.needsInput } : {}
        if (!request) return yield* speakIfCurrent(epoch, routed, gate)
        if (request._tag === "Presence") {
          yield* publish({ _tag: "PresenceRequested", presence: request.presence })
          if (request.presence === "muted" || routed.narration.shortSpoken.trim() === "") return false
          return yield* speakIfCurrent(epoch, routed)
        }
        if (request._tag === "View") {
          yield* publish({ _tag: "ViewRequested", view: request.view })
          return yield* speakIfCurrent(epoch, routed)
        }
        return yield* catchUpOnRequest(epoch, routed)
      })

    /**
     * Routes one utterance and speaks the reply if no barge-in happened since `epoch`. `text` is
     * what is routed (without a leading orchestrator name); `heardText` what the user said. A
     * follow-up is only shown and logged once the router has not called it side speech.
     */
    const respondTo = ({ epoch, focusAgentId, heardText, openedAtMs, peers, presence, source, text, via }: {
      readonly text: string
      readonly heardText?: string | undefined
      readonly focusAgentId: AgentId | null
      readonly source: "voice" | "typed"
      readonly epoch: number
      readonly via: AddressedVia
      readonly peers?: ReadonlyArray<PeerAgent> | undefined
      /** How present the asking app was when the words were heard. */
      readonly presence?: Presence | undefined
      /** When the capture opened (a spoken follow-up): a needs-input line counts only around it. */
      readonly openedAtMs?: number | undefined
    }) =>
      Effect.gen(function*() {
        const shown = heardText ?? text
        const userSaid = Effect.gen(function*() {
          // The live line and its logged copy share one id, so clients can de-duplicate them.
          const userSaidId = yield* nextId
          yield* publish({ _tag: "HostThinking", heardText: shown, targetHint: focusAgentId, userSaidId })
          yield* recordLater({
            event: "UserSaid",
            payload: { id: userSaidId, environment: config.environment, text: shown, targetAgentId: focusAgentId, at: yield* now, source }
          })
        })
        const waitForRoute = via === "followUp"
        if (!waitForRoute) yield* userSaid
        const agents = yield* listAgents(focusAgentId ? { include: [focusAgentId] } : undefined)
        // A follow-up to an agent's own approval request or question may answer it bare.
        const lastNeedsInput = via === "followUp" && openedAtMs !== undefined ? yield* needsInputFor(openedAtMs) : null
        const route = host.routeUtterance({
          heardText: text,
          focusAgentId,
          agents,
          via,
          ...(peers && peers.length > 0 ? { peers } : {}),
          ...(lastNeedsInput ? { context: { lastNeedsInput } } : {}),
          ...(presence ? { presence } : {})
        }).pipe(Effect.withSpan("GatewayHub.route", { attributes: { focused: focusAgentId !== null, via } }))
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
        yield* Effect.annotateCurrentSpan({ action: routed.receipt?.kind ?? "reply", speaker: routed.speaker, ignored: routed.ignored === true })
        if (routed.ignored === true && waitForRoute) {
          yield* Effect.logInfo(`[hub] the router left a ${via} utterance alone (${wordCountOf(text)} words)`)
          return { accepted: false, receipt: null, ignored: true }
        }
        if (routed.ignored === true) {
          // The app was already told the words were handled and waits for an answer: never
          // silence (the router answers named words itself; this guards against one that does not).
          yield* Effect.logWarning(`[hub] the router left a ${via} utterance alone; answering anyway`)
          yield* speakIfCurrent(epoch, { speaker: "host", agent: null, narration: plainNarration(NOT_CAUGHT), receipt: null })
          return { accepted: true, receipt: null, ignored: false }
        }
        if (waitForRoute) yield* userSaid
        if (routed.receipt) yield* publishReceipt(routed.receipt)
        // An approval or answer went out: the line that asked is no longer a bare answer's context.
        if (routed.receipt?.agentId && (routed.receipt.kind === "approved" || routed.receipt.kind === "answered")) {
          yield* clearNeedsInput(routed.receipt.agentId)
        }
        if (routed.awaitReply && routed.awaitReply.threadId !== focusAgentId) {
          yield* awaitReply(routed.awaitReply.threadId, routed.awaitReply.runId, epoch)
        }
        yield* fulfil(epoch, routed)
        // The fresh listing (status changes from the action) is not on the voice path.
        yield* Effect.forkIn(
          snapshotAgents().pipe(
            Effect.flatMap((updated) => publish({ _tag: "AgentsSnapshot", environment: config.environment, agents: updated })),
            Effect.catch((e) => Effect.logWarning(`[hub] post-utterance snapshot failed: ${e.reason}`))
          ),
          scope
        )
        return { accepted: true, receipt: routed.receipt, ignored: false }
      }).pipe(
        // A failed utterance reaches the app as an error; the log keeps the cause for debugging.
        Effect.tapError((e) =>
          Effect.logWarning(
            `[hub] utterance failed (${focusAgentId ? `to ${focusAgentId}` : "unfocused"}, ${wordCountOf(text)} words): ${e._tag}: ${e.reason}`
          )
        ),
        Effect.withSpan("GatewayHub.respond", { attributes: { source, focused: focusAgentId !== null, via } })
      )

    /** A typed (or test) utterance: a barge-in like opening the mic, then the reply. */
    const handleSpokenText = ({ focusAgentId, source = "typed", text }: {
      readonly text: string
      readonly focusAgentId: AgentId | null
      readonly source?: "voice" | "typed" | undefined
    }) =>
      Effect.suspend(() => {
        // The announcer waits while an utterance is answered; it looks again once it is.
        const answering = share(answeringRef)
        return Effect.gen(function*() {
          yield* answering.take
          const epoch = yield* bargeIn
          yield* Ref.set(cutRef, null)
          const { accepted, receipt } = yield* respondTo({
            text,
            focusAgentId,
            source,
            epoch,
            via: "direct",
            presence: yield* presenceNow
          })
          return { accepted, receipt }
        }).pipe(Effect.ensuring(answering.give.pipe(Effect.andThen(kick))))
      })

    // ---------------------------------------------------------------------------------------
    // Milestones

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
        // Raised while the gateway was down (T3 replays it on connect): kept to hear on request,
        // never spoken unasked.
        const replay = milestone.replay === true
        const awaitedBefore = HashMap.has(yield* Ref.get(awaitingRef), milestone.threadId)
        const include = awaitedBefore || milestone._tag === "NeedsInput" ? [milestone.threadId] : []
        const agents = yield* listAgents({ include })
        const agent = agents.find((a) => a.id === milestone.threadId)
        if (!agent) return
        yield* Effect.annotateCurrentSpan({ replay })

        if (milestone._tag === "RunSettled" && isStoppedOutcome(milestone.outcome)) {
          // An interrupted or cancelled run (typically the busy run T3 stopped because the user
          // just spoke to this thread) has no reply to speak. It never takes the awaited-reply
          // slot of the new run and never becomes an update to announce. If the user was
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
          // reply too; it is held and announced like any unawaited turn and the await stays.
          const { epoch: awaitedEpoch, matches } = replay
            ? { epoch: null, matches: false }
            : yield* takeAwaited(agent.id, milestone.runId)
          yield* rememberSettledRun(milestone.runId, milestone.outcome, matches)
          const turnId = yield* turnKey("run", milestone.runId, agent.id)
          const immediate = matches && awaitedEpoch !== null && (yield* maySpeakAwaited(startEpoch, awaitedEpoch))
          yield* Effect.annotateCurrentSpan({ turnId, immediate, awaited: matches })
          if (!immediate && (yield* deliveries.isKnown(agent.id, turnId))) {
            // Replayed after a restart, or already offered: refresh status only.
            return yield* publish({ _tag: "AgentUpdated", agent })
          }
          // A turn spoken now is recorded spoken in `TurnDeliveries` (durable: never offered
          // again) and becomes the Host's "last spoken" (what an unfocused "more" expands). A
          // turn held for later becomes both when the announcer speaks it.
          const narration = yield* host.summarizeAgent(agent, milestone.runId, { markSpoken: immediate }).pipe(
            Effect.tapError((e) => Effect.logWarning(`[milestone] no summary for ${agent.id}: ${e.reason}`)),
            Effect.option
          )
          if (Option.isNone(narration)) {
            return yield* publish({ _tag: "AgentUpdated", agent, reason: "run_settled" })
          }
          const spoken = narration.value
          // Summarizing takes a moment: the user may have started talking or barged in meanwhile.
          if (
            immediate && awaitedEpoch !== null && (yield* maySpeakAwaited(startEpoch, awaitedEpoch)) &&
            (yield* speak(
              { speaker: "agent", agent, narration: spoken, receipt: null },
              {
                epoch: startEpoch,
                overPlayback: true,
                awaitAudio: true,
                announce: Effect.asVoid(
                  publish({ _tag: "AgentUpdated", agent, reason: "run_settled", spokenSummary: spoken.shortSpoken })
                )
              }
            ))
          ) {
            return yield* background("recordSpoken", deliveries.recordSpoken(agent.id, turnId))
          }
          if (matches) yield* Effect.logInfo(`[milestone] ${agent.id}: not spoken now (the user is talking, or no audio); held instead`)
          const offeredAtMs = yield* now
          const offered = yield* deliveries.offer({
            agentId: agent.id,
            turnId,
            kind: "run_settled",
            spokenText: spoken.shortSpoken,
            canExpandMore: spoken.canExpandMore,
            attachments: spoken.attachments,
            offeredAtMs
          })
          yield* publish(
            offered === "offered"
              ? {
                _tag: "AgentUpdated",
                agent: withUnheard(agent, spoken.shortSpoken),
                reason: "run_settled",
                spokenSummary: spoken.shortSpoken
              }
              : { _tag: "AgentUpdated", agent }
          )
          if (offered === "offered" && !replay) yield* hold({ agentId: agent.id, turnId, kind: "run_settled", offeredAtMs })
          return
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
          const immediate = matches && awaitedEpoch !== null && (yield* maySpeakAwaited(startEpoch, awaitedEpoch))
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
          yield* Effect.annotateCurrentSpan({ turnId, immediate, awaited: matches })
          if (
            immediate &&
            (yield* speak(
              { speaker: "agent", agent, narration, receipt: null },
              {
                epoch: startEpoch,
                overPlayback: true,
                awaitAudio: true,
                needsInput: yield* needsInputOf(agent),
                announce: publish({ _tag: "AgentUpdated", agent, reason: "needs_input" }).pipe(
                  Effect.andThen(publish({ _tag: "AgentWaiting", agent, chime: config.environment, spokenPrompt })),
                  Effect.asVoid
                )
              }
            ))
          ) {
            return yield* background("recordSpoken", deliveries.recordSpoken(agent.id, turnId))
          }
          if (matches) yield* Effect.logInfo(`[milestone] ${agent.id}: not spoken now (the user is talking, or no audio); held instead`)
          const offeredAtMs = yield* now
          const offered = yield* deliveries.offer({
            agentId: agent.id,
            turnId,
            kind: "needs_input",
            spokenText: narration.shortSpoken,
            canExpandMore: narration.canExpandMore,
            attachments: narration.attachments,
            offeredAtMs
          })
          const shown = offered === "offered" ? withUnheard(agent, narration.shortSpoken) : agent
          yield* publish({ _tag: "AgentUpdated", agent: shown, reason: "needs_input" })
          // The chime only for a new question, not for one replayed after a restart, and never
          // while the user's apps are all quiet (the catch-up tells them when they are back).
          if (offered === "offered") {
            if (!(yield* quietNow)) yield* publish({ _tag: "AgentWaiting", agent: shown, chime: config.environment, spokenPrompt })
            if (!replay) yield* hold({ agentId: agent.id, turnId, kind: "needs_input", offeredAtMs })
          }
          return
        }

        yield* publish({ _tag: "AgentUpdated", agent, reason: "input_resolved" })
        yield* clearNeedsInput(agent.id, milestone.requestId || undefined)
        if (milestone.requestId) {
          yield* unhold(agent.id, `input:${milestone.requestId}`)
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

    // Forward T3 live milestones into GatewayEvents (status, chimes, spoken updates).
    yield* supervise("T3 milestone stream", Stream.runForEach(t3.milestones, handleMilestone))

    // A delivery that timed out, or was heard on another device: every app refreshes that agent.
    yield* supervise(
      "delivery notices",
      notices.notices.pipe(
        Stream.runForEach((notice) =>
          unhold(notice.agentId, notice.turnId).pipe(
            Effect.andThen(listAgents({ include: [notice.agentId] })),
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
            changePresence(
              Ref.update(subscribersRef, (m) => HashMap.set(m, clientId, Option.getOrElse(HashMap.get(m, clientId), () => 0) + 1))
            ),
            () =>
              changePresence(Effect.gen(function*() {
                const remaining = yield* Ref.modify(subscribersRef, (m) => {
                  const count = Option.getOrElse(HashMap.get(m, clientId), () => 1) - 1
                  return [count, count <= 0 ? HashMap.remove(m, clientId) : HashMap.set(m, clientId, count)]
                })
                // A client that went away no longer counts as present.
                if (remaining <= 0) yield* Ref.update(presenceRef, HashMap.remove(clientId))
                // Nobody is connected: an OpenMic without a clientId cannot keep presence either.
                if (HashMap.size(yield* Ref.get(subscribersRef)) === 0) {
                  yield* Ref.update(presenceRef, HashMap.remove(LEGACY_CLIENT))
                }
              }))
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

    // ---------------------------------------------------------------------------------------
    // Mic sessions

    const tooLongError = new SpeechError({
      stage: "stt",
      reason: `Recording too long (over ${MAX_SESSION_BYTES / 32_000 / 60} minutes); nothing was sent`
    })

    const failSession = (session: MicSession, error: SpeechError) =>
      Queue.fail(session.results, error).pipe(Effect.andThen(Effect.fail(error)))

    /**
     * A capture was decided. If it cut a line off and was not for the agents (nothing heard,
     * side speech, an echo), that line is played again once; if it was answered, the cut line
     * counts as heard.
     */
    const settleCut = (sessionId: SessionId, handled: boolean) =>
      Effect.gen(function*() {
        const cut = yield* Ref.get(cutRef)
        if (handled) {
          yield* Ref.set(cutRef, null)
          yield* Ref.set(replayRef, null)
        } else if (cut?.sessionId === sessionId) {
          yield* Ref.set(cutRef, null)
          yield* Ref.set(replayRef, cut.played)
        }
        yield* kick
      })

    /** Leaves a capture alone: nothing is shown, logged (but the reason and size) or said. */
    const ignoreCapture = (session: MicSession, words: number, reason: IgnoredReason | undefined) =>
      Effect.gen(function*() {
        yield* Effect.logInfo(`[hub] left a capture alone: ${reason ?? "nothing heard"} (${words} words, ${session.attention})`)
        yield* Effect.annotateCurrentSpan({ ignored: reason ?? "empty" })
        return new SttResult({
          text: "",
          partial: false,
          durationMs: 0,
          handled: false,
          ...(reason ? { ignoredReason: reason } : {})
        })
      })

    const closeMic = (sessionId: SessionId) => {
      // The capture counts as the user talking until it is decided (see `floorTaken`); an
      // answered one then counts as being answered until its reply has started.
      const deciding = share(decidingRef)
      const answering = share(answeringRef)
      return Effect.gen(function*() {
        yield* deciding.take
        const taken = yield* Ref.modify(sessionsRef, (m) => [HashMap.get(m, sessionId), HashMap.remove(m, sessionId)])
        if (Option.isNone(taken)) {
          yield* deciding.give
          if ((yield* Ref.get(closedSessionsRef)).includes(sessionId)) return // CloseMic is idempotent
          // CloseMic overtook its OpenMic: OpenMic will close the session as soon as it opens it.
          const nowMs = yield* now
          yield* Ref.update(earlySessionsRef, (early) =>
            updateEarly(early, sessionId, nowMs, (s) => ({ ...s, closeRequested: true })))
          return yield* Effect.logDebug(`[hub] CloseMic arrived before OpenMic for ${sessionId}`)
        }
        const session = taken.value
        const closedAtMs = yield* now
        yield* Ref.set(lastCaptureClosedRef, closedAtMs)
        yield* Ref.update(closedSessionsRef, (ids) => [sessionId, ...ids].slice(0, CLOSED_SESSION_MEMORY))
        yield* Effect.annotateCurrentSpan({ pcmBytes: session.byteLength, sampleRate: session.sampleRate, attention: session.attention })

        const decided = Effect.gen(function*() {
          if (session.byteLength < MIN_PCM_BYTES) {
            // An empty or accidental capture: nothing to transcribe or route.
            return { result: yield* ignoreCapture(session, 0, undefined), handle: null }
          }
          const pcm = concatChunks(session.chunks, session.byteLength)
          const heard = yield* stt.transcribePcm16(pcm, session.sampleRate).pipe(
            Effect.withSpan("GatewayHub.stt", { attributes: { pcmBytes: pcm.byteLength } }),
            Effect.catch((e) => failSession(session, e))
          )
          yield* Effect.annotateCurrentSpan({ "stt.durationMs": heard.durationMs, "stt.chars": heard.text.length })
          const words = wordCountOf(heard.text)
          if (words === 0) return { result: yield* ignoreCapture(session, 0, undefined), handle: null }

          // Addressing needs names only: it never waits on a brief.
          const agents = yield* listAgents({ briefs: false }).pipe(
            Effect.catch((e) =>
              Effect.logWarning(`[hub] listing for addressing failed: ${e.reason}`).pipe(Effect.as<ReadonlyArray<Agent>>([]))
            )
          )
          const nowMs = yield* now
          const decision = decide({
            text: heard.text,
            attention: session.attention,
            primary: session.primary,
            agents,
            peerNames: session.peers.map((p) => p.name),
            orchestratorNames,
            recentSpoken: recentSpokenTexts(yield* Ref.get(spokenRef), nowMs),
            playingAtOpen: session.playingAtOpen
          })
          if (decision._tag === "Ignore") {
            return { result: yield* ignoreCapture(session, words, ignoredReasonOf(decision.reason)), handle: null }
          }
          const { duplicate } = yield* Ref.modify(handledCapturesRef, (handled) => {
            const claim = claimCapture(handled, { clientId: session.clientId, openedAtMs: session.openedAtMs, closedAtMs })
            return [claim, claim.next]
          })
          if (duplicate) return { result: yield* ignoreCapture(session, words, "duplicate"), handle: null }
          // Answered: a barge-in for real (replies decided before it are stale), and the
          // announcer waits until the answer has started.
          const epoch = yield* bargeIn
          yield* answering.take
          // How present this app was as it heard the words (it restores presence itself once
          // it learns they were handled, so this is read now).
          const presence = Option.getOrUndefined(HashMap.get(yield* Ref.get(presenceRef), session.clientId))
          return {
            result: new SttResult({ text: heard.text, partial: false, durationMs: heard.durationMs, handled: true }),
            handle: { epoch, text: decision.text, via: decision.via satisfies AddressedVia, heardText: heard.text, presence }
          }
        }).pipe(Effect.ensuring(deciding.give))

        const { handle, result } = yield* decided.pipe(
          Effect.tapError(() => settleCut(sessionId, false))
        )
        if (handle === null) {
          yield* Queue.offer(session.results, result)
          yield* Queue.end(session.results)
          // A duplicate is a capture of something answered elsewhere: not a false barge-in.
          return yield* settleCut(sessionId, result.ignoredReason === "duplicate")
        }
        // Words the app is told were handled always get an answer: a failure is said aloud.
        const respond = respondTo({
          text: handle.text,
          heardText: handle.heardText,
          focusAgentId: session.focusAgentId,
          source: "voice",
          epoch: handle.epoch,
          via: handle.via,
          peers: session.peers,
          presence: handle.presence,
          openedAtMs: session.openedAtMs
        }).pipe(
          Effect.catch(() =>
            speakIfCurrent(handle.epoch, { speaker: "host", agent: null, narration: plainNarration(ANSWER_FAILED), receipt: null })
              .pipe(Effect.as({ accepted: false, receipt: null, ignored: false }))
          )
        )
        if (handle.via !== "followUp") {
          yield* Queue.offer(session.results, result)
          yield* Queue.end(session.results)
          yield* settleCut(sessionId, true)
          yield* respond
          return
        }
        // A follow-up may still turn out to be side speech: the app learns which once routed.
        const answered = yield* respond
        if (answered.ignored) {
          yield* Queue.offer(session.results, yield* ignoreCapture(session, wordCountOf(handle.heardText), "side_speech"))
          yield* Queue.end(session.results)
          return yield* settleCut(sessionId, false)
        }
        yield* Queue.offer(session.results, result)
        yield* Queue.end(session.results)
        yield* settleCut(sessionId, true)
      }).pipe(
        Effect.ensuring(deciding.give.pipe(Effect.andThen(answering.give), Effect.andThen(kick))),
        Effect.withSpan("GatewayHub.closeMic")
      )
    }

    return GatewayHub.of({
      events: Stream.fromPubSub(pubsub),
      subscribe,
      listAgents,
      snapshotAgents,
      handleMilestone,
      setPresence,
      setHandsFree,
      handleSpokenText,
      closeMic,

      openMic: ({ attention, clientId, focusAgentId, handsFree, peers, primary, sessionId }) =>
        Effect.gen(function*() {
          // Older apps say how present they are with `handsFree`; newer ones use SetPresence.
          if (attention === undefined) yield* setHandsFree(clientId ?? LEGACY_CLIENT, handsFree)
          const results = yield* Queue.unbounded<SttResult, SpeechError | Cause.Done>()
          // Audio (or the close) that overtook this OpenMic belongs to this capture.
          const early = yield* Ref.modify(earlySessionsRef, (m) => [HashMap.get(m, sessionId), HashMap.remove(m, sessionId)])
          const seed = Option.getOrElse(early, () => emptyEarly(0))
          const openedAtMs = yield* now
          // What was playing as the capture opened: words of it in the capture are the speaker.
          const playingNow = yield* Ref.get(playingRef)
          const playingAtOpen = (yield* Ref.get(spokenRef))
            .filter((l) =>
              l.startedAtMs <= openedAtMs &&
              (l.endsAtMs + PLAYING_AT_OPEN_GRACE_MS > openedAtMs || (playingNow?.id === l.id && playingNow.streaming))
            )
            .map((l) => l.text)
          const session: MicSession = {
            sessionId,
            focusAgentId,
            chunks: seed.chunks,
            byteLength: seed.byteLength,
            sampleRate: seed.sampleRate,
            results,
            clientId: clientId ?? LEGACY_CLIENT,
            openedAtMs,
            attention: attention ?? "direct",
            primary: primary ?? true,
            peers: peers ?? [],
            playingAtOpen
          }
          if (seed.tooLong) {
            // Audio that overtook this OpenMic was already over the cap: fail the capture.
            yield* Ref.update(closedSessionsRef, (ids) => [sessionId, ...ids].slice(0, CLOSED_SESSION_MEMORY))
            yield* Queue.fail(results, tooLongError)
            return Stream.fromQueue(results)
          }
          // Opening, or adopting audio that arrived first, happens in one step so no frame is lost.
          const replaced = yield* Ref.modify(sessionsRef, (m) => [HashMap.get(m, sessionId), HashMap.set(m, sessionId, session)])
          // Re-opening a session id ends the earlier capture's result stream.
          if (Option.isSome(replaced)) yield* Queue.end(replaced.value.results)

          // Barge-in: the capture is registered first (nothing new starts while it is open), then
          // whatever is playing stops at once. The line it cut off is remembered until the
          // capture is decided: answered, it counts as heard; not for the agents, it plays again.
          const nowMs = yield* now
          const playing = yield* Ref.get(playingRef)
          const stopped = yield* stopPlayback
          if (playing && !playing.replayed && (stopped || nowMs < playing.endsAtMs)) {
            yield* Ref.set(cutRef, { sessionId, played: playing })
          }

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
              Ref.modify(sessionsRef, (m) =>
                Option.exists(HashMap.get(m, sessionId), (s) => s.results === results)
                  ? [true, HashMap.remove(m, sessionId)]
                  : [false, m]
              ).pipe(Effect.flatMap((dropped) => (dropped ? settleCut(sessionId, false) : Effect.void)))
            )
          )
        }).pipe(Effect.withSpan("GatewayHub.openMic", {
          attributes: { handsFree, attention: attention ?? "direct", focused: focusAgentId !== null }
        })),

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
            yield* settleCut(sessionId, false)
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
            const narration = deliveryNarration(pending, pending.spokenText)
            const spoken = yield* speakIfCurrent(epoch, { speaker: "agent", agent, narration, receipt: null }, {
              awaitAudio: true,
              needsInput: pending.kind === "needs_input" ? yield* needsInputOf(agent) : undefined
            })
            // A barge-in since the tap stopped it from playing (or no audio came out): it stays unheard.
            if (!spoken) return false
            yield* unhold(agentId, pending.turnId)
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
          // Stopped on purpose: nothing cut off is played again.
          yield* Ref.set(cutRef, null)
          yield* Ref.set(replayRef, null)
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
          // A request of several questions stays open (and heard) until its last answer.
          const resolved = kind === "approval"
            ? yield* t3.respondApproval({ threadId: agentId, requestId, decision }).pipe(Effect.as(true))
            : (yield* t3.answerQuestion({ threadId: agentId, requestId, answer: answer ?? heardText }))._tag === "Sent"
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
          if (resolved) {
            yield* clearNeedsInput(agentId, requestId)
            yield* unhold(agentId, `input:${requestId}`)
            yield* background("withdraw", deliveries.withdraw(agentId, `input:${requestId}`))
          }
          return receipt
        }).pipe(Effect.withSpan("GatewayHub.respondPending", { attributes: { kind, decision } }))
    })
  })
)
