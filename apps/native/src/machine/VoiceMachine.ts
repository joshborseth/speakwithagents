import {
  type Agent,
  type AgentId,
  type AudioChunk,
  Environment,
  GatewayEvent,
  HOST_MOVEMENT,
  HOST_PERSONA,
  type MovementSignature,
  type Presence,
  SessionId,
  TranscriptItem,
  type VoicePhase
} from "@swa/protocol"
import {
  Clock,
  Context,
  Duration,
  Effect,
  Fiber,
  Layer,
  Random,
  Ref,
  Schema,
  type Scope,
  Stream,
  SubscriptionRef
} from "effect"
import { Event, Machine, State } from "effect-machine"
import { AudioBridge } from "../services/AudioBridge.ts"
import { FeedbackService } from "../services/FeedbackService.ts"
import { GatewayClient } from "../services/GatewayClient.ts"
import { GlobalHotkeyService } from "../services/GlobalHotkeyService.ts"
import { LiveActivityService } from "../services/LiveActivityService.ts"
import { SpeechHistory } from "../services/SpeechHistory.ts"
import { Nocturne } from "../theme/Nocturne.ts"
import { attentionAt, type ConversationWindow, needsYou } from "./Attention.ts"
import { DEMO_AGENTS, DEMO_TRANSCRIPT, demoScript } from "./DemoData.ts"
import { CUE_HANGOVER, type ListenMode, makeMicUplink, type MicUplink, SPEECH_TAIL_HANGOVER } from "./MicUplink.ts"
import { appendLine, mergeHistory } from "./Transcript.ts"

export { needsYou } from "./Attention.ts"
export { DEMO_AGENTS, DEMO_TRANSCRIPT } from "./DemoData.ts"

export const VoiceState = State({
  Offline: {},
  Muted: {},
  Listening: {},
  Hearing: {},
  Thinking: {},
  HostSpeaking: {},
  AgentSpeaking: {}
})
export type VoiceState = typeof VoiceState.Type

export const VoiceEvent = Event({
  /**
   * The UI's one control, a tap anywhere: mutes or unmutes, wakes the app from quiet, or tries
   * the lost microphone again at once.
   */
  ToggledMute: {},
  /** The app went to the background (`active: false`) or came back. */
  ForegroundChanged: { active: Schema.Boolean },
  /** The Mac menu-bar switch: `live` true means the microphone is on; false is the hard mute. */
  SetLive: { live: Schema.Boolean },
  GatewayEventReceived: { event: GatewayEvent },
  /** The endpointer heard speech start; `sessionId` is the session opened for it. */
  SpeechStarted: { sessionId: SessionId },
  /** An utterance reached its end and was sent to the gateways. */
  SpeechEnded: { sessionId: SessionId },
  /** A gateway handled the utterance (`environment`); `text` is what it heard. */
  UtteranceHeard: { sessionId: SessionId, environment: Environment, text: Schema.String },
  /** The gateways left the utterance alone or heard nothing (`failure` null), or every one failed. */
  UtteranceDropped: { sessionId: SessionId, failure: Schema.NullOr(Schema.String) },
  /** The microphone sent its last chunk: stopped by us, or by the system (a phone call). */
  CaptureEnded: {},
  /** `startCapture` failed. */
  CaptureFailed: { code: Schema.NullOr(Schema.String), message: Schema.String },
  /** Audio arrived while the microphone was lost: it works again (a retry, or native by itself). */
  CaptureResumed: {},
  /** Time for the next try at starting a lost microphone. */
  MicRetryDue: {},
  /** The microphone has been lost long enough to say so aloud. */
  MicNoticeDue: {},
  /** The current utterance finished playing (fallback timer, or demo playback). */
  PlaybackEnded: { utteranceId: Schema.String },
  /** Native playback ended by itself (`SWAPlaybackEnded`): played out, or cut by the system. */
  NativePlaybackEnded: { reason: Schema.Literals(["drained", "interrupted", "deviceChanged"]) },
  /** No reply (or no outcome) came in time. */
  ReplyTimedOut: {},
  /** A short-lived caption ("you said", an action line) expires. */
  CaptionExpired: { token: Schema.Number },
  /** Lines from the gateways' event logs: history, and what the other device heard. */
  HistoryReceived: { items: Schema.Array(TranscriptItem) },
  ConnectionChanged: { personal: Schema.Boolean, work: Schema.Boolean },
  SessionReset: {
    mode: Schema.Literals(["demo", "live", "none"]),
    personal: Schema.Boolean,
    work: Schema.Boolean
  }
})
export type VoiceEvent = typeof VoiceEvent.Type

export interface Speaker {
  readonly kind: "host" | "agent" | "you" | "offline"
  readonly agentId: AgentId | null
  readonly name: string
  readonly threadTitle: string
  readonly environment: Environment | "both" | "offline"
  readonly colorHex: string
  readonly accentHex: string
  readonly movement: MovementSignature
}

export interface VoiceSnapshot {
  readonly phase: VoicePhase
  readonly muted: boolean
  readonly presence: Presence
  readonly connected: boolean
  readonly agents: ReadonlyArray<Agent>
  readonly transcript: ReadonlyArray<TranscriptItem>
  readonly activeSpeaker: Speaker
  /** The line under the orb: what is being said or heard. Empty when there is nothing to say. */
  readonly caption: string
  /** The first agent that needs the user (approval or question), else null. */
  readonly needsYouAgentId: AgentId | null
}

/**
 * What the session talks to: `demo` plays a scripted showcase by itself (no
 * microphone), `live` follows the gateways, and `none` is an empty session
 * waiting for the user to configure a gateway or pick demo.
 */
export type SessionMode = "demo" | "live" | "none"

export class VoiceTiming extends Context.Service<VoiceTiming, {
  /** Demo: from the scripted question to its answer. */
  readonly think: Duration.Input
  /** Demo: how long a scripted utterance pretends to play. */
  readonly speak: Duration.Input
  /** Demo: the quiet before each round of the script. */
  readonly demoGap: Duration.Input
  /**
   * Speaking normally ends on native's "playback drained" event. If that
   * never comes, it ends this long after the estimated end of the audio.
   */
  readonly playbackFallbackTail: Duration.Input
  /**
   * How long Thinking (or an utterance's outcome) is waited for. Longer than the gateway's own
   * limit on its orchestrator (30 s by default, plus a margin), so the gateway's answer or its
   * apology always arrives first.
   */
  readonly replyTimeout: Duration.Input
  /** How long a passing caption ("you said", an action) stays. */
  readonly captionHold: Duration.Input
  /** The conversation window after the app spoke or the user was heard. */
  readonly conversationWindow: Duration.Input
}>()("swa/VoiceTiming") {
  static readonly layer = Layer.succeed(VoiceTiming, {
    think: "600 millis",
    speak: "3 seconds",
    demoGap: "2 seconds",
    playbackFallbackTail: "2 seconds",
    replyTimeout: "45 seconds",
    captionHold: "4 seconds",
    conversationWindow: "8 seconds"
  })
}

type UtteranceStarted = Extract<GatewayEvent, { readonly _tag: "UtteranceStarted" }>

/** The utterance whose audio plays. */
interface Playing {
  readonly utteranceId: string
  readonly environment: Environment
  readonly speaker: Speaker
  readonly text: string
  /** When the audio handed to native will have played. */
  readonly endsAtMs: number
  /** The gateway has sent all of it (`UtteranceEnded`). */
  readonly ended: boolean
  /** Speech from the gateways opens a conversation window; the app's own notices do not. */
  readonly opensWindow: boolean
}

/** An utterance waiting for the floor, with the audio that came for it so far. */
interface Queued {
  readonly started: UtteranceStarted
  readonly chunks: ReadonlyArray<AudioChunk>
  readonly ended: boolean
}

interface InternalContext {
  readonly mode: SessionMode
  readonly agents: ReadonlyArray<Agent>
  readonly transcript: ReadonlyArray<TranscriptItem>
  readonly connected: boolean
  /** Connected at least once since the session started ("Connecting…" until then). */
  readonly everConnected: boolean
  /** The gateway that answers for the orchestrator: Personal when connected, else Work. */
  readonly primary: Environment | null
  /** Hard mute (a tap, the hotkey): the microphone is off until a tap or the hotkey. */
  readonly muted: boolean
  /**
   * What the gateways are told. `muted` without `muted: true` is quiet (asked for by voice):
   * the microphone stays open and only an utterance the orchestrator handles wakes the app.
   */
  readonly presence: Presence
  /** The presence to return to on unmute or waking. */
  readonly unmutedPresence: Exclude<Presence, "muted">
  /**
   * The microphone stopped by itself and won't start: `retrying` on a backoff until it works,
   * `denied` (permission off) until a tap or the app returns to the foreground.
   */
  readonly micLost: "retrying" | "denied" | null
  readonly micLostAtMs: number
  /** Tries since the microphone was lost; sets the backoff. */
  readonly micRetries: number
  /** The app said aloud that it can't hear; not again until the microphone has worked. */
  readonly micNoticed: boolean
  /**
   * Quiet, and the orchestrator handled an utterance of this device's: the reply to it (or the
   * action it asked for) wakes the app. The handled outcome alone does not: the gateway sends it
   * before it routes the words, which may be "go quiet" again.
   */
  readonly wakePending: boolean
  /** The microphone should be running (we started it and haven't stopped it). */
  readonly capturing: boolean
  readonly captureStartedAtMs: number
  /** When we last stopped the microphone: its final chunk is ours, not the system's. */
  readonly captureStoppedAtMs: number
  /** The utterance the user is saying now. */
  readonly hearing: SessionId | null
  /**
   * Utterances that ended and whose outcome is still out, oldest first. A reply starting to
   * play answers them all: an outcome arriving after that only passes by.
   */
  readonly awaiting: ReadonlyArray<SessionId>
  /** A handled utterance's reply hasn't started. */
  readonly thinking: boolean
  readonly playing: Playing | null
  readonly queue: ReadonlyArray<Queued>
  readonly window: ConversationWindow
  readonly flash: { readonly text: string; readonly token: number } | null
  readonly flashSeq: number
  readonly lastChimeAtMs: number
  readonly lastReceiptId: string | null
}

/** At most this many utterances wait for the floor; the oldest goes first. */
const MAX_QUEUE = 4

/** An unprompted utterance's soft cue is skipped this soon after a waiting chime. */
const CHIME_COVERS_CUE_MS = 2_000

/** Capture ending again this soon after it started is given up on (no restart loop). */
const CAPTURE_RESTART_GUARD_MS = 2_000

/** A final chunk this soon after our own `stopCapture` is that stop's. */
const OWN_STOP_MS = 1_500

/**
 * Native's `drained` counts only once the gateway has sent the whole
 * utterance and near the estimated end: a drain from before this utterance's
 * audio was queued can still arrive after it (native events and the socket
 * are separate channels).
 */
const DRAIN_SLACK_MS = 500

/** Tries at starting a lost microphone: these delays, then every `MIC_RETRY_EVERY_MS`. */
const MIC_RETRY_DELAYS_MS: ReadonlyArray<number> = [2_000, 4_000, 8_000]
const MIC_RETRY_EVERY_MS = 30_000

/** A microphone lost this long (and still lost) is worth saying aloud. */
const MIC_NOTICE_AFTER_MS = 30_000

/** Utterances the app says itself (through a gateway's `Speak`) have ids with this prefix. */
const LOCAL_UTTERANCE = "local-"

const MUTED_CAPTION = "Muted"
export const QUIET_CAPTION = `Quiet. Say “${HOST_PERSONA.name}”.`
export const MIC_RETRYING_CAPTION = "Reconnecting the microphone…"
export const MIC_DENIED_CAPTION = "Microphone is off in Settings"
export const MIC_LOST_NOTICE = "I can't hear you. Open the app to bring me back."
export const MIC_DENIED_NOTICE = "I don't have microphone access. Turn it on in Settings."
const OFFLINE_CAPTION = "Not connected"
const CONNECTING_CAPTION = "Connecting…"

const hostSpeaker = (): Speaker => ({
  kind: "host",
  agentId: null,
  name: HOST_PERSONA.name,
  threadTitle: "Your agents",
  environment: "both",
  colorHex: HOST_PERSONA.colorHex,
  accentHex: HOST_PERSONA.accentHex,
  movement: HOST_MOVEMENT
})

const youSpeaker = (): Speaker => ({
  kind: "you",
  agentId: null,
  name: "You",
  threadTitle: "",
  environment: "both",
  colorHex: Nocturne.colors.you,
  accentHex: Nocturne.colors.youAccent,
  movement: HOST_MOVEMENT
})

const offlineSpeaker = (): Speaker => ({
  kind: "offline",
  agentId: null,
  name: "Disconnected",
  threadTitle: "Gateway unreachable",
  environment: "offline",
  colorHex: Nocturne.colors.offline,
  accentHex: Nocturne.colors.offline,
  movement: HOST_MOVEMENT
})

const speakerOf = (u: UtteranceStarted): Speaker => ({
  kind: u.speaker,
  agentId: u.agentId,
  name: u.agentName,
  threadTitle: u.threadTitle,
  environment: u.environment,
  colorHex: u.colorHex,
  accentHex: u.accentHex,
  movement: u.movement
})

/** Quiet: asked by voice to go quiet, the microphone open for the orchestrator's name only. */
const isQuiet = (ctx: { readonly muted: boolean; readonly presence: Presence }) =>
  !ctx.muted && ctx.presence === "muted"

const isLocal = (utteranceId: string) => utteranceId.startsWith(LOCAL_UTTERANCE)

/**
 * The phase. Quiet and a lost microphone show as `Muted` (a calm, dim orb) without
 * `muted`; only speech playing (such as the app's notice that it can't hear) shows over them.
 */
export const phaseOf = (ctx: InternalContext): VoicePhase => {
  if (ctx.mode === "none" || (ctx.mode === "live" && !ctx.connected)) return "Offline"
  if (ctx.muted) return "Muted"
  const resting = isQuiet(ctx) || ctx.micLost !== null
  if (ctx.hearing !== null && !resting) return "Hearing"
  if (ctx.playing !== null) return ctx.playing.speaker.kind === "host" ? "HostSpeaking" : "AgentSpeaking"
  if (resting) return "Muted"
  if (ctx.awaiting.length > 0) return "Hearing"
  return ctx.thinking ? "Thinking" : "Listening"
}

/** One word for the Mac menu bar. */
export const statusWord = (phase: VoicePhase): string => {
  switch (phase) {
    case "HostSpeaking":
    case "AgentSpeaking":
      return "Speaking"
    default:
      return phase
  }
}

/** The menu bar's word: quiet and a lost microphone say what they are, not "Muted". */
const menuStatus = (ctx: InternalContext, phase: VoicePhase): string =>
  phase !== "Muted" || ctx.muted
    ? statusWord(phase)
    : ctx.micLost === "denied"
    ? "Microphone off"
    : ctx.micLost === "retrying"
    ? "Reconnecting"
    : "Quiet"

const buildSnapshot = (ctx: InternalContext): VoiceSnapshot => {
  const phase = phaseOf(ctx)
  const flash = ctx.flash?.text ?? ""
  let speaker: Speaker
  let caption: string
  switch (phase) {
    case "Offline":
      speaker = offlineSpeaker()
      caption = ctx.mode === "live" && !ctx.everConnected ? CONNECTING_CAPTION : OFFLINE_CAPTION
      break
    case "Muted":
      speaker = hostSpeaker()
      // Hard mute shows a line passing by; quiet and a lost microphone say how to get back.
      caption = ctx.muted
        ? ctx.flash?.text ?? MUTED_CAPTION
        : ctx.micLost === "denied"
        ? MIC_DENIED_CAPTION
        : ctx.micLost === "retrying"
        ? MIC_RETRYING_CAPTION
        : QUIET_CAPTION
      break
    case "Hearing":
      speaker = youSpeaker()
      caption = ""
      break
    case "HostSpeaking":
    case "AgentSpeaking":
      speaker = ctx.playing!.speaker
      caption = ctx.playing!.text
      break
    default:
      speaker = hostSpeaker()
      caption = flash
  }
  return {
    phase,
    muted: ctx.muted,
    presence: ctx.presence,
    connected: ctx.connected,
    agents: ctx.agents,
    transcript: ctx.transcript,
    activeSpeaker: speaker,
    caption,
    needsYouAgentId: ctx.agents.find(needsYou)?.id ?? null
  }
}

const upsertAgent = (agents: ReadonlyArray<Agent>, updated: Agent): ReadonlyArray<Agent> => {
  const idx = agents.findIndex((a) => a.id === updated.id)
  if (idx === -1) return [...agents, updated]
  return agents.map((a, i) => (i === idx ? updated : a))
}

const mergeEnvironmentAgents = (
  current: ReadonlyArray<Agent>,
  environment: Environment,
  incoming: ReadonlyArray<Agent>
): ReadonlyArray<Agent> => [...current.filter((a) => a.environment !== environment), ...incoming]

/** Milliseconds of audio in a PCM16 mono chunk. */
const chunkMs = (chunk: { readonly pcm16: Uint8Array; readonly sampleRate: number }) =>
  chunk.sampleRate > 0 ? (chunk.pcm16.byteLength / 2 / chunk.sampleRate) * 1000 : 0

const primaryOf = (status: { readonly personal: boolean; readonly work: boolean }): Environment | null =>
  status.personal ? "personal" : status.work ? "work" : null

const transcriptLine = (u: UtteranceStarted, now: number) =>
  new TranscriptItem({
    id: u.utteranceId,
    speaker: u.speaker,
    agentId: u.agentId,
    agentName: u.agentName,
    threadTitle: u.threadTitle,
    environment: u.environment,
    colorHex: u.colorHex,
    text: u.text,
    canExpandMore: u.canExpandMore,
    attachments: u.attachments,
    timestampMs: now
  })

const initialContextFor = (
  mode: SessionMode,
  status: { readonly personal: boolean; readonly work: boolean }
): InternalContext => {
  const primary = mode === "demo" ? "personal" : primaryOf(status)
  const connected = mode === "demo" || primary !== null
  return {
    mode,
    agents: mode === "demo" ? DEMO_AGENTS : [],
    transcript: mode === "demo" ? DEMO_TRANSCRIPT : [],
    connected,
    everConnected: connected,
    primary,
    muted: false,
    presence: "live",
    unmutedPresence: "live",
    micLost: null,
    micLostAtMs: 0,
    micRetries: 0,
    micNoticed: false,
    wakePending: false,
    capturing: false,
    captureStartedAtMs: 0,
    captureStoppedAtMs: Number.NEGATIVE_INFINITY,
    hearing: null,
    awaiting: [],
    thinking: false,
    playing: null,
    queue: [],
    window: { owner: null, untilMs: 0 },
    flash: null,
    flashSeq: 0,
    lastChimeAtMs: Number.NEGATIVE_INFINITY,
    lastReceiptId: null
  }
}

type Timer = Ref.Ref<Fiber.Fiber<void> | null>

interface MachineRuntimeDeps {
  readonly audio: Context.Service.Shape<typeof AudioBridge>
  /** Cues that also keep the microphone from taking them for speech. */
  readonly feedback: Context.Service.Shape<typeof FeedbackService>
  readonly liveActivity: Context.Service.Shape<typeof LiveActivityService>
  readonly hotkey: Context.Service.Shape<typeof GlobalHotkeyService>
  readonly gateway: Context.Service.Shape<typeof GatewayClient>
  readonly timing: Context.Service.Shape<typeof VoiceTiming>
  readonly mic: MicUplink
  readonly scope: Scope.Scope
  readonly store: SubscriptionRef.SubscriptionRef<InternalContext>
  readonly snapshotsRef: SubscriptionRef.SubscriptionRef<VoiceSnapshot>
  readonly playbackTimer: Timer
  readonly replyTimer: Timer
  readonly flashTimer: Timer
  readonly micRetryTimer: Timer
  readonly micNoticeTimer: Timer
  /** The demo's self-running script. */
  readonly demoLoop: Timer
  readonly sendSelf: (event: VoiceEvent) => Effect.Effect<void>
}

class VoiceRuntime extends Context.Service<VoiceRuntime, MachineRuntimeDeps>()("swa/VoiceRuntime") {}

/** Runs `effect` in the background (gateway and native calls), so the machine never waits on them. */
const background = <A, E>(effect: Effect.Effect<A, E>) =>
  VoiceRuntime.use((rt) => Effect.forkIn(Effect.ignore(effect), rt.scope).pipe(Effect.asVoid))

/** Sends `event` to the machine after `delay`, replacing the timer in `slot`. */
const scheduleSelf = (slot: (rt: MachineRuntimeDeps) => Timer, delay: Duration.Input, event: VoiceEvent) =>
  VoiceRuntime.use((rt) =>
    Effect.gen(function*() {
      const previous = yield* Ref.getAndSet(slot(rt), null)
      if (previous !== null) yield* Fiber.interrupt(previous)
      const fiber = yield* Effect.sleep(delay).pipe(Effect.andThen(rt.sendSelf(event)), Effect.forkIn(rt.scope))
      yield* Ref.set(slot(rt), fiber)
    })
  )

const cancelTimer = (slot: (rt: MachineRuntimeDeps) => Timer) =>
  VoiceRuntime.use((rt) =>
    Ref.getAndSet(slot(rt), null).pipe(
      Effect.flatMap((fiber) => (fiber === null ? Effect.void : Fiber.interrupt(fiber)))
    )
  )

const getStore = VoiceRuntime.use((rt) => SubscriptionRef.get(rt.store))

const updateStore = (f: (s: InternalContext) => InternalContext) =>
  VoiceRuntime.use((rt) => SubscriptionRef.update(rt.store, f))

const isLive = Effect.map(getStore, (s) => s.mode === "live")

/** Tells the gateways the presence (live sessions only: demo and none have no gateway). */
const pushPresence = (presence: Presence) =>
  VoiceRuntime.use((rt) =>
    Effect.gen(function*() {
      if (yield* isLive) yield* background(rt.gateway.setPresence(presence))
    })
  )

/** Shows a passing caption for `captionHold`. */
const flash = (text: string) =>
  VoiceRuntime.use((rt) =>
    Effect.gen(function*() {
      const ctx = yield* SubscriptionRef.updateAndGet(rt.store, (s) => ({
        ...s,
        flash: { text, token: s.flashSeq + 1 },
        flashSeq: s.flashSeq + 1
      }))
      yield* scheduleSelf((r) => r.flashTimer, rt.timing.captionHold, VoiceEvent.CaptionExpired({ token: ctx.flashSeq }))
    })
  )

const openWindow = (owner: Environment | null) =>
  VoiceRuntime.use((rt) =>
    Effect.gen(function*() {
      const now = yield* Clock.currentTimeMillis
      const span = Duration.toMillis(Duration.fromInputUnsafe(rt.timing.conversationWindow))
      yield* updateStore((s) => ({ ...s, window: { owner: owner ?? s.primary, untilMs: now + span } }))
    })
  )

/**
 * Starts the microphone in the background; a failure comes back as `CaptureFailed`.
 *
 * Native takes a moment to open it. A mute (or a session that no longer listens) in that
 * moment sends its stop before there is anything to stop, so the start checks again once it
 * is through and stops what it opened: the microphone is never left open behind a mute.
 */
const startCapture = VoiceRuntime.use((rt) =>
  Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis
    yield* updateStore((s) => ({ ...s, capturing: true, captureStartedAtMs: now }))
    yield* Effect.forkIn(
      rt.audio.startCapture.pipe(
        Effect.andThen(
          Effect.gen(function*() {
            if (!(yield* SubscriptionRef.get(rt.store)).capturing) yield* rt.audio.stopCapture
          })
        ),
        Effect.catch((error) => rt.sendSelf(VoiceEvent.CaptureFailed({ code: error.code, message: error.message })))
      ),
      rt.scope
    )
  })
)

/** Stops playback and forgets everything waiting to play. */
const silence = VoiceRuntime.use((rt) =>
  Effect.gen(function*() {
    const ctx = yield* getStore
    if (ctx.playing !== null) yield* rt.audio.stopPlayback
    yield* cancelTimer((r) => r.playbackTimer)
    yield* updateStore((s) => ({ ...s, playing: null, queue: [] }))
  })
)

/**
 * Brings the side effects in line with the context and publishes the snapshot: the
 * microphone runs while a live session is not muted, the endpointer listens while a gateway
 * is connected (with barge-in thresholds while the app speaks), and the menu bar and Live
 * Activity follow. Every handler ends here, with the state the context implies.
 *
 * The microphone keeps running through a disconnect: in the background iOS refuses to start
 * recording again, so stopping it for a short network drop would end listening until the
 * user opens the app.
 */
const commit = Effect.gen(function*() {
  const rt = yield* VoiceRuntime
  let ctx = yield* SubscriptionRef.get(rt.store)
  const wanted = ctx.mode === "live" && !ctx.muted
  // A lost microphone is started again by its own retries, not on every commit.
  if (wanted && !ctx.capturing && ctx.micLost === null) {
    yield* startCapture
  } else if (!wanted && ctx.capturing) {
    const now = yield* Clock.currentTimeMillis
    yield* SubscriptionRef.update(rt.store, (s) => ({ ...s, capturing: false, captureStoppedAtMs: now }))
    yield* rt.mic.cancel
    yield* rt.audio.stopCapture
  }
  ctx = yield* SubscriptionRef.get(rt.store)
  const listen: ListenMode | null = !ctx.capturing || !ctx.connected
    ? null
    : ctx.playing !== null
    ? "bargeIn"
    : "normal"
  yield* rt.mic.setListening(listen)

  const snap = buildSnapshot(ctx)
  yield* SubscriptionRef.set(rt.snapshotsRef, snap)
  const waiting = snap.agents.filter(needsYou)
  yield* rt.liveActivity.sync({
    phase: snap.phase,
    speakerName: snap.activeSpeaker.name,
    threadTitle: snap.activeSpeaker.threadTitle,
    environment: snap.activeSpeaker.environment,
    colorHex: snap.activeSpeaker.colorHex,
    waitingCount: waiting.length,
    waitingAgentName: waiting[0]?.persona.name ?? null,
    status: snap.phase === "Muted" && !ctx.muted ? snap.caption : null,
    quiet: isQuiet(ctx) && ctx.micLost === null
  })
  yield* rt.hotkey.updateMenuBar({
    waitingCount: waiting.length,
    status: menuStatus(ctx, snap.phase),
    colorHex: snap.activeSpeaker.colorHex,
    handsFree: !snap.muted,
    waitingAgents: waiting.map((a) => ({
      id: a.id,
      name: a.persona.name,
      thread: a.title,
      environment: a.environment,
      colorHex: a.persona.colorHex
    }))
  })
  return VoiceState[snap.phase]
})

const cancelMicTimers = Effect.andThen(cancelTimer((r) => r.micRetryTimer), cancelTimer((r) => r.micNoticeTimer))

/** The hard mute: the microphone goes off, nothing plays or chimes, until a tap or the hotkey. */
const mute = VoiceRuntime.use((rt) =>
  Effect.gen(function*() {
    const ctx = yield* getStore
    if (!ctx.muted) yield* rt.feedback.bargeInSnap
    yield* silence
    yield* cancelTimer((r) => r.replyTimer)
    yield* cancelTimer((r) => r.flashTimer)
    // Muted, a lost microphone is not tried again; unmuting starts it afresh.
    yield* cancelMicTimers
    // The utterance in progress is dropped, not sent.
    yield* rt.mic.cancel
    yield* updateStore((s) => ({
      ...s,
      muted: true,
      presence: "muted",
      micLost: null,
      micRetries: 0,
      micNoticed: false,
      wakePending: false,
      hearing: null,
      awaiting: [],
      thinking: false,
      flash: null
    }))
    if (ctx.presence !== "muted") yield* pushPresence("muted")
  })
)

const unmute = VoiceRuntime.use((rt) =>
  Effect.gen(function*() {
    const ctx = yield* getStore
    if (!ctx.muted) return
    yield* rt.feedback.pressToTalkTick
    yield* updateStore((s) => ({ ...s, muted: false, presence: s.unmutedPresence, flash: null }))
    yield* pushPresence(ctx.unmutedPresence)
    yield* openWindow(null)
  })
)

/**
 * Quiet (asked for by voice): the gateways hold everything and nothing plays, but the
 * microphone stays open, every utterance goes out as `ambient`, and the orchestrator's name
 * wakes the app. What the user was waiting for is forgotten, so the outcome of the very
 * utterance that asked for quiet can't wake it again. Asked again while quiet, it stays quiet
 * (no second snap, nothing pushed) and forgets that utterance the same way.
 */
const goQuiet = VoiceRuntime.use((rt) =>
  Effect.gen(function*() {
    const ctx = yield* getStore
    if (ctx.muted) return
    if (ctx.presence === "muted") {
      yield* cancelTimer((r) => r.replyTimer)
      return yield* updateStore((s) => ({ ...s, awaiting: [], thinking: false, wakePending: false }))
    }
    // The one sign that it heard.
    yield* rt.feedback.bargeInSnap
    yield* silence
    yield* cancelTimer((r) => r.replyTimer)
    yield* cancelTimer((r) => r.flashTimer)
    yield* updateStore((s) => ({
      ...s,
      presence: "muted",
      unmutedPresence: ctx.presence === "focus" ? "focus" : "live",
      awaiting: [],
      thinking: false,
      wakePending: false,
      flash: null,
      window: { owner: null, untilMs: 0 }
    }))
    yield* pushPresence("muted")
  })
)

/**
 * Out of quiet, to `presence` (the one from before quiet, unless the user asked for another);
 * every gateway is told. A tap also opens the conversation window.
 */
const wake = (presence: Exclude<Presence, "muted">, byTap: boolean) =>
  VoiceRuntime.use((rt) =>
    Effect.gen(function*() {
      const ctx = yield* getStore
      if (!isQuiet(ctx)) return
      if (byTap) yield* rt.feedback.pressToTalkTick
      yield* updateStore((s) => ({ ...s, presence, unmutedPresence: presence, wakePending: false, flash: null }))
      yield* pushPresence(presence)
      if (byTap) yield* openWindow(null)
    })
  )

/** The microphone stopped and won't start: retry on a backoff, and say so if it stays lost. */
const loseMic = (denied: boolean) =>
  Effect.gen(function*() {
    const ctx = yield* getStore
    const now = yield* Clock.currentTimeMillis
    const first = ctx.micLost === null
    yield* updateStore((s) => ({
      ...s,
      capturing: false,
      micLost: denied ? "denied" : "retrying",
      micLostAtMs: first ? now : s.micLostAtMs,
      micRetries: first ? 0 : s.micRetries
    }))
    if (denied) {
      // No loop: the permission is the user's to change in Settings.
      yield* cancelMicTimers
      return yield* maybeSayMicLost
    }
    // Already retrying: the next try is scheduled.
    if (ctx.micLost === "retrying") return
    yield* scheduleSelf((r) => r.micRetryTimer, Duration.millis(MIC_RETRY_DELAYS_MS[0]!), VoiceEvent.MicRetryDue)
    yield* scheduleSelf(
      (r) => r.micNoticeTimer,
      Duration.millis(Math.max(0, MIC_NOTICE_AFTER_MS - (now - (first ? now : ctx.micLostAtMs)))),
      VoiceEvent.MicNoticeDue
    )
  })

/** Tries to start a lost microphone now, and schedules the next try in case this one fails too. */
const retryMic = Effect.gen(function*() {
  const ctx = yield* getStore
  if (ctx.micLost === null || ctx.muted || ctx.mode !== "live") return
  const attempt = ctx.micRetries + 1
  yield* updateStore((s) => ({ ...s, micRetries: attempt }))
  yield* startCapture
  // A denied microphone is tried once per tap or return to the foreground, never on a timer.
  if (ctx.micLost === "denied") return
  const delay = MIC_RETRY_DELAYS_MS[attempt] ?? MIC_RETRY_EVERY_MS
  yield* scheduleSelf((r) => r.micRetryTimer, Duration.millis(delay), VoiceEvent.MicRetryDue)
})

/**
 * Says once, aloud through the primary gateway in the orchestrator's voice, that the app can't
 * hear: at once for a denied permission, after `MIC_NOTICE_AFTER_MS` otherwise. Not while hard
 * muted (the user turned it off) or with no gateway to speak through.
 */
const maybeSayMicLost: Effect.Effect<void, never, VoiceRuntime> = Effect.gen(function*() {
  const ctx = yield* getStore
  if (ctx.micLost === null || ctx.micNoticed || ctx.muted || ctx.mode !== "live" || ctx.primary === null) return
  const now = yield* Clock.currentTimeMillis
  if (ctx.micLost === "retrying" && now - ctx.micLostAtMs < MIC_NOTICE_AFTER_MS) return
  yield* updateStore((s) => ({ ...s, micNoticed: true }))
  yield* sayLocally(ctx.primary, ctx.micLost === "denied" ? MIC_DENIED_NOTICE : MIC_LOST_NOTICE)
})

/**
 * Speaks `text` in the orchestrator's voice through `environment`'s `Speak` RPC, played like
 * any unprompted utterance (it waits its turn and never cuts speech off) but with no
 * conversation window after it and no transcript line.
 */
const sayLocally = (environment: Environment, text: string) =>
  VoiceRuntime.use((rt) =>
    Effect.gen(function*() {
      const now = yield* Clock.currentTimeMillis
      const utteranceId = `${LOCAL_UTTERANCE}${now}`
      const send = (event: GatewayEvent) => rt.sendSelf(VoiceEvent.GatewayEventReceived({ event }))
      yield* onUtteranceStarted({
        _tag: "UtteranceStarted",
        utteranceId,
        speaker: "host",
        agentId: null,
        agentName: HOST_PERSONA.name,
        threadTitle: "",
        environment,
        colorHex: HOST_PERSONA.colorHex,
        accentHex: HOST_PERSONA.accentHex,
        movement: HOST_MOVEMENT,
        text,
        canExpandMore: false,
        attachments: [],
        unprompted: true
      })
      yield* background(
        rt.gateway.speak({ environment, voice: HOST_PERSONA.kokoroVoice, lang: HOST_PERSONA.lang, text }).pipe(
          Stream.runForEach((chunk) => send({ _tag: "UtteranceAudio", utteranceId, chunk })),
          Effect.ensuring(send({ _tag: "UtteranceEnded", utteranceId }))
        )
      )
    })
  )

/** Starts playing an utterance, with the audio that already came for it. */
const play = (u: UtteranceStarted, chunks: ReadonlyArray<AudioChunk>, ended: boolean) =>
  VoiceRuntime.use((rt) =>
    Effect.gen(function*() {
      const ctx = yield* getStore
      const now = yield* Clock.currentTimeMillis
      // Nobody asked for it: a soft cue first, unless a waiting chime just said as much.
      if (u.unprompted === true && now - ctx.lastChimeAtMs >= CHIME_COVERS_CUE_MS) yield* rt.feedback.actionConfirmTick
      let endsAtMs = now
      for (const chunk of chunks) {
        yield* rt.audio.playPcmChunk(chunk)
        endsAtMs += chunkMs(chunk)
      }
      const prompted = u.unprompted !== true
      yield* updateStore((s) => ({
        ...s,
        playing: {
          utteranceId: u.utteranceId,
          environment: u.environment,
          speaker: speakerOf(u),
          text: u.text,
          endsAtMs,
          ended,
          opensWindow: !isLocal(u.utteranceId)
        },
        // The reply the user was waiting for has started: it answers what the user said, so an
        // outcome that arrives after it (a follow-up's comes after the gateway routed it) is late.
        thinking: prompted ? false : s.thinking,
        awaiting: prompted ? [] : s.awaiting,
        flash: null
      }))
      if (prompted) yield* cancelTimer((r) => r.replyTimer)
      if (ctx.mode === "demo") {
        yield* scheduleSelf((r) => r.playbackTimer, rt.timing.speak, VoiceEvent.PlaybackEnded({ utteranceId: u.utteranceId }))
      } else {
        yield* scheduleFallbackEnd
      }
    })
  )

/**
 * While the gateway has not sent the whole utterance, the fallback end waits this long past the
 * audio received so far: more audio may still be on its way, but a gateway that went silent
 * (it died before `UtteranceEnded`) must not keep the app speaking forever.
 */
const UNENDED_FALLBACK_MS = 8_000

/**
 * Ends the speaking phase a little after the audio's estimated end, in case native never says
 * it drained or the gateway never sends `UtteranceEnded`. Rescheduled as audio arrives.
 */
const scheduleFallbackEnd = VoiceRuntime.use((rt) =>
  Effect.gen(function*() {
    const ctx = yield* getStore
    if (ctx.playing === null) return
    const remaining = Math.max(0, ctx.playing.endsAtMs - (yield* Clock.currentTimeMillis))
    const tail = ctx.playing.ended
      ? Duration.fromInputUnsafe(rt.timing.playbackFallbackTail)
      : Duration.millis(UNENDED_FALLBACK_MS)
    yield* scheduleSelf(
      (r) => r.playbackTimer,
      Duration.sum(Duration.millis(remaining), tail),
      VoiceEvent.PlaybackEnded({ utteranceId: ctx.playing.utteranceId })
    )
  })
)

/** Plays the next waiting utterance, unless the user is talking. */
const playNext = Effect.gen(function*() {
  const ctx = yield* getStore
  if (ctx.playing !== null || ctx.hearing !== null || ctx.muted) return
  const next = ctx.queue[0]
  if (next === undefined) return
  // Quiet: only the app's own notices play.
  if (isQuiet(ctx) && !isLocal(next.started.utteranceId)) return
  yield* updateStore((s) => ({ ...s, queue: s.queue.slice(1) }))
  yield* play(next.started, next.chunks, next.ended)
})

/** The utterance has played: the conversation window opens for its gateway, and the next one plays. */
const endPlayback = VoiceRuntime.use((rt) =>
  Effect.gen(function*() {
    const ctx = yield* getStore
    if (ctx.playing === null) return
    yield* cancelTimer((r) => r.playbackTimer)
    // The last of the voice still rings in the room for a moment.
    yield* rt.mic.suppress(SPEECH_TAIL_HANGOVER)
    yield* updateStore((s) => ({ ...s, playing: null }))
    if (ctx.playing.opensWindow) yield* openWindow(ctx.playing.environment)
    yield* playNext
  })
)

const enqueue = (u: UtteranceStarted) =>
  updateStore((s) => {
    // A reply replaces whatever its own gateway had waiting: the gateway decided.
    const kept = u.unprompted === true ? s.queue : s.queue.filter((q) => q.started.environment !== u.environment)
    const queue = [...kept, { started: u, chunks: [], ended: false }]
    return { ...s, queue: queue.length > MAX_QUEUE ? queue.slice(queue.length - MAX_QUEUE) : queue }
  })

const onUtteranceStarted = (u: UtteranceStarted) =>
  VoiceRuntime.use((rt) =>
    Effect.gen(function*() {
      const now = yield* Clock.currentTimeMillis
      const local = isLocal(u.utteranceId)
      if (!local) yield* updateStore((s) => ({ ...s, transcript: appendLine(s.transcript, transcriptLine(u, now)) }))
      const ctx = yield* getStore
      if (phaseOf(ctx) === "Offline") return
      // Muted: nothing plays, the line only passes by.
      if (ctx.muted) return local ? undefined : yield* flash(u.text)
      if (isQuiet(ctx) && !local) {
        // Quiet: only the reply to an utterance of this device's that the orchestrator handled
        // wakes the app. Another device's reply, or one while this device's outcome is still
        // unknown, plays nowhere here.
        if (u.unprompted === true || !ctx.wakePending) return
        yield* wake(ctx.unmutedPresence, false)
      }
      // The user is talking: the gateway cuts this utterance as the capture opens and plays it
      // again from the start if the capture turns out to be noise. Keeping it would play it twice.
      if (ctx.hearing !== null) return
      if (ctx.playing === null) return yield* play(u, [], false)
      // Each gateway only knows its own speech: a new utterance from the one speaking replaces
      // it; anything else (and anything nobody asked for) waits its turn.
      if (u.unprompted !== true && u.environment === ctx.playing.environment) {
        yield* rt.audio.stopPlayback
        yield* cancelTimer((r) => r.playbackTimer)
        yield* updateStore((s) => ({
          ...s,
          playing: null,
          queue: s.queue.filter((q) => q.started.environment !== u.environment)
        }))
        return yield* play(u, [], false)
      }
      yield* enqueue(u)
    })
  )

const onGatewayEvent = (gw: GatewayEvent) =>
  VoiceRuntime.use((rt) =>
    Effect.gen(function*() {
      switch (gw._tag) {
        case "AgentsSnapshot":
          return yield* updateStore((s) => ({ ...s, agents: mergeEnvironmentAgents(s.agents, gw.environment, gw.agents) }))
        case "AgentUpdated":
          return yield* updateStore((s) => ({ ...s, agents: upsertAgent(s.agents, gw.agent) }))
        case "AgentWaiting": {
          yield* updateStore((s) => ({ ...s, agents: upsertAgent(s.agents, gw.agent) }))
          const ctx = yield* getStore
          if (ctx.muted || isQuiet(ctx)) return
          yield* rt.feedback.waitingChime(gw.chime)
          const now = yield* Clock.currentTimeMillis
          return yield* updateStore((s) => ({ ...s, lastChimeAtMs: now }))
        }
        case "HostThinking": {
          const now = yield* Clock.currentTimeMillis
          const heard = gw.heardText.trim()
          if (heard.length > 0) {
            const line = new TranscriptItem({
              // The logged `UserSaid` id, when the gateway sends it, so history dedupes by id.
              id: gw.userSaidId ?? `tx-you-${now}`,
              speaker: "you",
              agentId: null,
              agentName: "You",
              threadTitle: "",
              environment: null,
              colorHex: Nocturne.colors.you,
              text: heard,
              canExpandMore: false,
              attachments: [],
              timestampMs: now
            })
            yield* updateStore((s) => ({ ...s, transcript: appendLine(s.transcript, line) }))
          }
          const ctx = yield* getStore
          if (ctx.muted || isQuiet(ctx) || phaseOf(ctx) === "Offline") return
          // Words heard on another device belong to its user: only the transcript shows them.
          // Thinking is for an utterance of this device's (or the demo's scripted question).
          if (ctx.awaiting.length === 0 && ctx.mode !== "demo") return
          yield* updateStore((s) => ({ ...s, thinking: true }))
          if (heard.length > 0) yield* flash(`“${heard}”`)
          return yield* scheduleSelf((r) => r.replyTimer, rt.timing.replyTimeout, VoiceEvent.ReplyTimedOut)
        }
        case "UtteranceStarted":
          return yield* onUtteranceStarted(gw)
        case "UtteranceAudio": {
          const ctx = yield* getStore
          if (ctx.playing?.utteranceId === gw.utteranceId) {
            yield* rt.audio.playPcmChunk(gw.chunk)
            const now = yield* Clock.currentTimeMillis
            yield* updateStore((s) =>
              s.playing === null
                ? s
                : { ...s, playing: { ...s.playing, endsAtMs: Math.max(now, s.playing.endsAtMs) + chunkMs(gw.chunk) } }
            )
            // Demo playback ends on its own timer.
            return ctx.mode === "demo" ? undefined : yield* scheduleFallbackEnd
          }
          // Audio of a waiting utterance is kept for it; any other (cut off, dropped) goes.
          return yield* updateStore((s) => ({
            ...s,
            queue: s.queue.map((q) => q.started.utteranceId === gw.utteranceId ? { ...q, chunks: [...q.chunks, gw.chunk] } : q)
          }))
        }
        case "UtteranceEnded": {
          const ctx = yield* getStore
          if (ctx.playing?.utteranceId === gw.utteranceId) {
            yield* updateStore((s) => (s.playing === null ? s : { ...s, playing: { ...s.playing, ended: true } }))
            // Demo playback ends on its own timer.
            return ctx.mode === "demo" ? undefined : yield* scheduleFallbackEnd
          }
          return yield* updateStore((s) => ({
            ...s,
            queue: s.queue.map((q) => (q.started.utteranceId === gw.utteranceId ? { ...q, ended: true } : q))
          }))
        }
        case "ActionExecuted": {
          const ctx = yield* getStore
          if (ctx.lastReceiptId === gw.receipt.id) return
          yield* updateStore((s) => ({ ...s, lastReceiptId: gw.receipt.id }))
          // Quiet: the action this device's handled utterance asked for wakes the app.
          if (isQuiet(ctx) && ctx.wakePending) yield* wake(ctx.unmutedPresence, false)
          const now = yield* getStore
          if (!now.muted && !isQuiet(now)) yield* rt.feedback.actionConfirmTick
          return yield* flash(gw.receipt.summary)
        }
        case "PresenceRequested": {
          const ctx = yield* getStore
          // By voice, "go quiet" is quiet: the microphone stays open for the orchestrator's name.
          if (gw.presence === "muted") return yield* goQuiet
          const presence = gw.presence
          // Unmuting is the user's to do (the microphone is off): remember the mode for then.
          if (ctx.muted) return yield* updateStore((s) => ({ ...s, unmutedPresence: presence }))
          if (isQuiet(ctx)) return yield* wake(presence, false)
          yield* updateStore((s) => ({ ...s, presence, unmutedPresence: presence }))
          if (ctx.presence !== presence) yield* pushPresence(presence)
          return
        }
        case "ViewRequested":
          // The screen opens or closes its sheet; on a Mac the window comes forward too.
          if (gw.view === "transcript") yield* rt.hotkey.openMainWindow
          return
      }
    })
  )

/**
 * The tap and the hotkey: unmute, try a lost microphone again at once, wake from quiet, or mute.
 */
const toggleMute = Effect.gen(function*() {
  const ctx = yield* getStore
  if (ctx.muted) yield* unmute
  else if (ctx.micLost !== null) yield* retryMic
  else if (isQuiet(ctx)) yield* wake(ctx.unmutedPresence, true)
  else yield* mute
})

const isPermissionDenied = (code: string | null, message: string) =>
  code === "MIC_PERMISSION_DENIED" || /permission/i.test(message)

export const voiceMachine = Machine.make({
  state: VoiceState,
  event: VoiceEvent,
  initial: VoiceState.Listening
})
  .onAny(VoiceEvent.ToggledMute, () => Effect.andThen(toggleMute, commit))
  .onAny(VoiceEvent.SetLive, ({ event }) =>
    Effect.gen(function*() {
      // The menu's switch says what it now shows (on: the microphone is open); only a change counts.
      const ctx = yield* getStore
      if (event.live && ctx.muted) yield* unmute
      else if (!event.live && !ctx.muted) yield* mute
      return yield* commit
    }))
  .onAny(VoiceEvent.ForegroundChanged, ({ event }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      const ctx = yield* getStore
      // The background keeps recording (the audio background mode). Back in front, sockets may
      // have died meanwhile: check them, and make sure the microphone runs.
      if (event.active && ctx.mode === "live") {
        yield* background(rt.gateway.resync)
        // The foreground is where iOS lets a lost microphone start again: try at once.
        if (ctx.micLost !== null) yield* retryMic
        else if (ctx.capturing) yield* startCapture
      }
      return yield* commit
    }))
  .onAny(VoiceEvent.SpeechStarted, ({ event }) =>
    Effect.gen(function*() {
      const ctx = yield* getStore
      if (ctx.muted || !ctx.capturing) return yield* commit
      // Barge-in: the user talks over the app. Cut the voice at once and drop what waits; no
      // snap sound here, it would land in the recording of what the user is saying.
      if (ctx.playing !== null || ctx.queue.length > 0) yield* silence
      yield* updateStore((s) => ({ ...s, hearing: event.sessionId, flash: null }))
      return yield* commit
    }))
  .onAny(VoiceEvent.SpeechEnded, ({ event }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      const ctx = yield* getStore
      if (ctx.hearing === event.sessionId) {
        yield* updateStore((s) => ({ ...s, hearing: null, awaiting: [...s.awaiting, event.sessionId] }))
        yield* scheduleSelf((r) => r.replyTimer, rt.timing.replyTimeout, VoiceEvent.ReplyTimedOut)
        yield* playNext
      }
      return yield* commit
    }))
  .onAny(VoiceEvent.UtteranceHeard, ({ event }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      const ctx = yield* getStore
      if (ctx.muted) return yield* commit
      if (isQuiet(ctx)) {
        // Quiet: remember that this device was answered; its reply or action wakes the app. An
        // outcome for an utterance forgotten on going quiet (the one that asked for it) is not.
        if (!ctx.awaiting.includes(event.sessionId)) return yield* commit
        yield* updateStore((s) => ({
          ...s,
          awaiting: s.awaiting.filter((id) => id !== event.sessionId),
          wakePending: true
        }))
        yield* scheduleSelf((r) => r.replyTimer, rt.timing.replyTimeout, VoiceEvent.ReplyTimedOut)
        return yield* commit
      }
      yield* openWindow(event.environment)
      // A reply already started for it (a follow-up's outcome comes after the gateway routed
      // it): the reply was the answer, so nothing more to show or wait for.
      if (!ctx.awaiting.includes(event.sessionId)) return yield* commit
      yield* updateStore((s) => ({
        ...s,
        awaiting: s.awaiting.filter((id) => id !== event.sessionId),
        thinking: true
      }))
      // The user's one eyes-free sign that they were heard (not over a newer utterance).
      if (ctx.hearing === null) yield* rt.feedback.thinkingPulse
      yield* flash(`“${event.text.trim()}”`)
      yield* scheduleSelf((r) => r.replyTimer, rt.timing.replyTimeout, VoiceEvent.ReplyTimedOut)
      return yield* commit
    }))
  .onAny(VoiceEvent.UtteranceDropped, ({ event }) =>
    Effect.gen(function*() {
      const ctx = yield* getStore
      // Side speech is silent; only a gateway failure is worth a line (not over speech).
      if (event.failure !== null && !ctx.muted && !isQuiet(ctx) && ctx.playing === null) {
        yield* flash(`Couldn't reach your agents: ${event.failure}`)
      }
      // An outcome that arrives after a reply started answered nothing still awaited.
      if (!ctx.awaiting.includes(event.sessionId)) return yield* commit
      yield* updateStore((s) => ({ ...s, awaiting: s.awaiting.filter((id) => id !== event.sessionId) }))
      yield* playNext
      return yield* commit
    }))
  .onAny(VoiceEvent.ReplyTimedOut, () =>
    Effect.gen(function*() {
      // No reply came: a quiet app stays quiet.
      yield* updateStore((s) => ({ ...s, thinking: false, awaiting: [], wakePending: false }))
      yield* playNext
      return yield* commit
    }))
  .onAny(VoiceEvent.CaptureEnded, () =>
    Effect.gen(function*() {
      const ctx = yield* getStore
      const now = yield* Clock.currentTimeMillis
      // Our own stop (also one just before a restart) ends with a final chunk too.
      if (!ctx.capturing || ctx.muted || now - ctx.captureStoppedAtMs < OWN_STOP_MS) return yield* commit
      if (now - ctx.captureStartedAtMs < CAPTURE_RESTART_GUARD_MS) {
        // It won't stay on (iOS refuses a restart in the background): retry on a backoff.
        yield* Effect.logWarning(`[mic] capture ended ${now - ctx.captureStartedAtMs} ms after it started; retrying`)
        yield* loseMic(false)
        return yield* commit
      }
      // The system ended it (a phone call): start again.
      yield* startCapture
      return yield* commit
    }))
  .onAny(VoiceEvent.CaptureFailed, ({ event }) =>
    Effect.gen(function*() {
      const ctx = yield* getStore
      // A later start or stop overtook this one.
      if (event.code === "CANCELLED" || !ctx.capturing || ctx.muted) return yield* commit
      yield* Effect.logWarning(`[mic] could not start the microphone (${event.code ?? "no code"}): ${event.message}`)
      yield* loseMic(isPermissionDenied(event.code, event.message))
      return yield* commit
    }))
  .onAny(VoiceEvent.CaptureResumed, () =>
    Effect.gen(function*() {
      const ctx = yield* getStore
      if (ctx.micLost === null) return yield* commit
      // It hears again: carry on, no tap. Losing it again may be said aloud again.
      const now = yield* Clock.currentTimeMillis
      yield* cancelMicTimers
      yield* updateStore((s) => ({
        ...s,
        micLost: null,
        micRetries: 0,
        micNoticed: false,
        capturing: true,
        captureStartedAtMs: now
      }))
      return yield* commit
    }))
  .onAny(VoiceEvent.MicRetryDue, () => Effect.andThen(retryMic, commit))
  .onAny(VoiceEvent.MicNoticeDue, () => Effect.andThen(maybeSayMicLost, commit))
  .onAny(VoiceEvent.PlaybackEnded, ({ event }) =>
    Effect.gen(function*() {
      if ((yield* getStore).playing?.utteranceId === event.utteranceId) yield* endPlayback
      return yield* commit
    }))
  .onAny(VoiceEvent.NativePlaybackEnded, ({ event }) =>
    Effect.gen(function*() {
      const ctx = yield* getStore
      if (ctx.playing === null || ctx.mode === "demo") return yield* commit
      // The system cut the sound (a call, headphones unplugged): the utterance is over.
      const now = yield* Clock.currentTimeMillis
      if (event.reason !== "drained" || (ctx.playing.ended && now >= ctx.playing.endsAtMs - DRAIN_SLACK_MS)) {
        yield* endPlayback
      }
      return yield* commit
    }))
  .onAny(VoiceEvent.CaptionExpired, ({ event }) =>
    Effect.andThen(
      updateStore((s) => (s.flash?.token === event.token ? { ...s, flash: null } : s)),
      commit
    ))
  .onAny(VoiceEvent.HistoryReceived, ({ event }) =>
    Effect.andThen(
      updateStore((s) => ({ ...s, transcript: mergeHistory(s.transcript, event.items) })),
      commit
    ))
  .onAny(VoiceEvent.GatewayEventReceived, ({ event }) => Effect.andThen(onGatewayEvent(event.event), commit))
  // Only a live session follows the gateways' connections.
  .onAny(VoiceEvent.ConnectionChanged, ({ event }) =>
    Effect.gen(function*() {
      const ctx = yield* getStore
      if (ctx.mode !== "live") return yield* commit
      const rt = yield* VoiceRuntime
      const primary = primaryOf(event)
      if (primary === null && ctx.connected) {
        yield* silence
        yield* cancelTimer((r) => r.replyTimer)
        // The utterance in progress has nowhere to go. The microphone keeps running.
        yield* rt.mic.cancel
        yield* updateStore((s) => ({ ...s, hearing: null, awaiting: [], thinking: false, flash: null }))
      } else {
        // A gateway that went down sends no more of its speech: the utterance of its that
        // plays ends now, and what it had waiting goes.
        const down = (env: Environment) => (env === "personal" ? !event.personal : !event.work)
        if (ctx.queue.some((q) => down(q.started.environment))) {
          yield* updateStore((s) => ({ ...s, queue: s.queue.filter((q) => !down(q.started.environment)) }))
        }
        if (ctx.playing !== null && down(ctx.playing.environment)) {
          // No conversation window for a gateway that is gone.
          yield* rt.audio.stopPlayback
          yield* cancelTimer((r) => r.playbackTimer)
          yield* updateStore((s) => ({ ...s, playing: null }))
          yield* playNext
        }
      }
      yield* updateStore((s) => ({
        ...s,
        connected: primary !== null,
        everConnected: s.everConnected || primary !== null,
        primary
      }))
      // A notice that waited for a gateway to speak through.
      yield* maybeSayMicLost
      return yield* commit
    }))
  // Switching between demo, live and no gateway at runtime starts a fresh session.
  .onAny(VoiceEvent.SessionReset, ({ event }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      const ctx = yield* getStore
      yield* silence
      yield* rt.mic.cancel
      yield* cancelTimer((r) => r.replyTimer)
      yield* cancelTimer((r) => r.flashTimer)
      yield* cancelTimer((r) => r.demoLoop)
      yield* cancelMicTimers
      // A running microphone carries over; `commit` stops it if the new session has no use for it.
      // Live to live (saved gateway settings) keeps the user's mute: saving must never open the
      // microphone. Any other switch, a first pairing included, starts live.
      const keepMute = ctx.mode === "live" && event.mode === "live"
      const fresh = initialContextFor(event.mode, event)
      const next: InternalContext = {
        ...fresh,
        capturing: ctx.capturing,
        captureStartedAtMs: ctx.captureStartedAtMs,
        captureStoppedAtMs: ctx.captureStoppedAtMs,
        ...(keepMute
          ? {
            muted: ctx.muted,
            presence: ctx.presence,
            unmutedPresence: ctx.unmutedPresence
          }
          : {})
      }
      yield* SubscriptionRef.set(rt.store, next)
      if (event.mode === "live") yield* background(rt.gateway.setPresence(next.presence))
      if (event.mode === "demo") {
        const loop = yield* runDemo.pipe(Effect.forkIn(rt.scope))
        yield* Ref.set(rt.demoLoop, loop)
      }
      return yield* commit
    }))

/**
 * The demo's showcase: the script's events go into the machine as if a gateway sent them,
 * round after round. Muting pauses it before the next step.
 */
const runDemo = VoiceRuntime.use((rt) =>
  Effect.gen(function*() {
    // Waits out a mute, then gives the user a moment before the show goes on.
    const unmuted = Effect.gen(function*() {
      if (!(yield* SubscriptionRef.get(rt.store)).muted) return
      yield* SubscriptionRef.changes(rt.store).pipe(Stream.filter((s) => !s.muted), Stream.runHead)
      yield* Effect.sleep(rt.timing.demoGap)
    })
    for (let round = 0;; round++) {
      for (const step of demoScript(round)) {
        yield* unmuted
        if (step._tag === "Pause") {
          yield* Effect.sleep(
            step.after === "round"
              ? rt.timing.demoGap
              : step.after === "question"
              ? rt.timing.think
              : Duration.sum(Duration.fromInputUnsafe(rt.timing.speak), Duration.fromInputUnsafe(rt.timing.demoGap))
          )
        } else {
          for (const event of step.events) yield* rt.sendSelf(VoiceEvent.GatewayEventReceived({ event }))
        }
      }
    }
  })
)

const makeVoiceSessionEffect = (initialMode: SessionMode) =>
  Effect.gen(function*() {
    const audio = yield* AudioBridge
    const rawFeedback = yield* FeedbackService
    const liveActivity = yield* LiveActivityService
    const hotkey = yield* GlobalHotkeyService
    const gateway = yield* GatewayClient
    const timing = yield* VoiceTiming
    const scope = yield* Effect.scope

    // A live session starts as connected until the gateways say otherwise.
    const initialContext = initialContextFor(initialMode, { personal: true, work: false })
    const store = yield* SubscriptionRef.make(initialContext)
    const snapshotsRef = yield* SubscriptionRef.make(buildSnapshot(initialContext))
    const sendSelfRef = yield* Ref.make<(event: VoiceEvent) => Effect.Effect<void>>(() => Effect.void)
    const sendSelf = (event: VoiceEvent) => Effect.flatMap(Ref.get(sendSelfRef), (send) => send(event))

    const sessionCounter = yield* Ref.make(0)
    const newSessionId = Effect.gen(function*() {
      const n = yield* Ref.updateAndGet(sessionCounter, (c) => c + 1)
      const now = yield* Clock.currentTimeMillis
      const salt = yield* Random.nextIntBetween(0, 0x7fffffff)
      return SessionId.make(`sess-${now.toString(36)}-${salt.toString(36)}-${n}`)
    })

    const mic = yield* makeMicUplink({
      gateway,
      scope,
      newSessionId,
      // Read when speech starts: a follow-up for the gateway the user is talking with.
      attention: Effect.gen(function*() {
        const ctx = yield* SubscriptionRef.get(store)
        // Quiet: no follow-ups, so only the orchestrator's name is answered.
        if (isQuiet(ctx)) return { personal: "ambient", work: "ambient" } as const
        const speaking = ctx.playing !== null && ctx.playing.opensWindow ? ctx.playing.environment : null
        return attentionAt(ctx.window, speaking, yield* Clock.currentTimeMillis)
      }),
      onStart: (sessionId) => sendSelf(VoiceEvent.SpeechStarted({ sessionId })),
      onEnd: (sessionId) => sendSelf(VoiceEvent.SpeechEnded({ sessionId })),
      onOutcome: (outcome) =>
        outcome._tag === "Heard"
          ? sendSelf(VoiceEvent.UtteranceHeard({
            sessionId: outcome.sessionId,
            environment: outcome.environment,
            text: outcome.text
          }))
          : sendSelf(VoiceEvent.UtteranceDropped({
            sessionId: outcome.sessionId,
            failure: outcome._tag === "Failed" ? outcome.reason : null
          })),
      onCaptureEnded: sendSelf(VoiceEvent.CaptureEnded)
    })

    // Every cue the app plays mutes the speech detector briefly, so its own tick or chime
    // can't open an utterance.
    const cue = <E>(effect: Effect.Effect<void, E>) => Effect.andThen(mic.suppress(CUE_HANGOVER), effect)
    const feedback: Context.Service.Shape<typeof FeedbackService> = {
      pressToTalkTick: cue(rawFeedback.pressToTalkTick),
      bargeInSnap: cue(rawFeedback.bargeInSnap),
      waitingChime: (env) => cue(rawFeedback.waitingChime(env)),
      thinkingPulse: cue(rawFeedback.thinkingPulse),
      actionConfirmTick: cue(rawFeedback.actionConfirmTick)
    }

    const timer = () => Ref.make<Fiber.Fiber<void> | null>(null)
    const actor = yield* Machine.scoped(Machine.spawn(voiceMachine)).pipe(
      Effect.provideService(VoiceRuntime, {
        audio,
        feedback,
        liveActivity,
        hotkey,
        gateway,
        timing,
        mic,
        scope,
        store,
        snapshotsRef,
        playbackTimer: yield* timer(),
        replyTimer: yield* timer(),
        flashTimer: yield* timer(),
        micRetryTimer: yield* timer(),
        micNoticeTimer: yield* timer(),
        demoLoop: yield* timer(),
        sendSelf
      })
    )
    yield* Ref.set(sendSelfRef, (event) => actor.send(event))
    yield* actor.start

    yield* gateway.events.pipe(
      Stream.runForEach((event) => actor.send(VoiceEvent.GatewayEventReceived({ event }))),
      Effect.forkScoped
    )
    yield* gateway.connections.pipe(
      Stream.runForEach((status) =>
        actor.send(VoiceEvent.ConnectionChanged({ personal: status.personalConnected, work: status.workConnected }))
      ),
      Effect.forkScoped
    )
    // The Mac hotkey and the menu's switch mute and unmute; its other items are the UI's.
    yield* hotkey.hotkeyEvents.pipe(
      Stream.runForEach((ev) => {
        switch (ev._tag) {
          case "ToggleMute":
            return actor.send(VoiceEvent.ToggledMute)
          case "SetLive":
            return actor.send(ev.live === null ? VoiceEvent.ToggledMute : VoiceEvent.SetLive({ live: ev.live }))
          default:
            return Effect.void
        }
      }),
      Effect.forkScoped
    )
    yield* audio.playbackEnded.pipe(
      Stream.runForEach((reason) => actor.send(VoiceEvent.NativePlaybackEnded({ reason }))),
      Effect.forkScoped
    )
    // Microphone audio goes to the endpointer. Audio arriving while the microphone was lost
    // means it works again (a retry worked, or native resumed it by itself after a call).
    yield* audio.pcmChunks.pipe(
      Stream.runForEach((captured) =>
        Effect.gen(function*() {
          if (!captured.chunk.final && (yield* SubscriptionRef.get(store)).micLost !== null) {
            yield* actor.send(VoiceEvent.CaptureResumed)
          }
          yield* mic.offer(captured.chunk, captured.rms)
        })
      ),
      Effect.forkScoped
    )

    // Let forked stream subscribers attach to their PubSubs before callers emit events.
    yield* Effect.yieldNow
    yield* Effect.yieldNow

    yield* actor.send(VoiceEvent.SessionReset({ mode: initialMode, personal: true, work: false }))

    return {
      send: (event: VoiceEvent) => actor.send(event),
      reset: (mode: SessionMode) =>
        gateway.currentStatus.pipe(
          Effect.flatMap((status) =>
            actor.send(VoiceEvent.SessionReset({
              mode,
              personal: status.personal._tag === "Connected",
              work: status.work._tag === "Connected"
            }))
          )
        ),
      mode: Effect.map(SubscriptionRef.get(store), (s) => s.mode),
      snapshot: SubscriptionRef.get(snapshotsRef),
      snapshots: SubscriptionRef.changes(snapshotsRef)
    }
  })

/**
 * VoiceSession service exposing the `effect-machine` actor's snapshots for
 * `effect/ui`. `reset` switches it between demo, live and no gateway at runtime.
 */
export class VoiceSession extends Context.Service<VoiceSession, {
  readonly send: (event: VoiceEvent) => Effect.Effect<void>
  readonly reset: (mode: SessionMode) => Effect.Effect<void>
  readonly mode: Effect.Effect<SessionMode>
  readonly snapshot: Effect.Effect<VoiceSnapshot>
  readonly snapshots: Stream.Stream<VoiceSnapshot>
}>()("swa/VoiceSession") {
  /** Starts empty, for the app: `GatewaySettings` picks demo or live once settings load. */
  static readonly layer = Layer.effect(VoiceSession, makeVoiceSessionEffect("none")).pipe(
    Layer.provide(VoiceTiming.layer)
  )

  /** Starts live and connected (Personal), for tests. */
  static readonly layerLive = Layer.effect(VoiceSession, makeVoiceSessionEffect("live")).pipe(
    Layer.provide(VoiceTiming.layer)
  )

  static readonly layerDemo = Layer.effect(VoiceSession, makeVoiceSessionEffect("demo")).pipe(
    Layer.provide(VoiceTiming.layer)
  )

  /** Feeds the gateways' event-log history into the session's transcript. */
  static readonly historyBridge = Layer.effectDiscard(
    Effect.gen(function*() {
      const session = yield* VoiceSession
      const history = yield* SpeechHistory
      yield* history.items.pipe(
        Stream.runForEach((items) => session.send(VoiceEvent.HistoryReceived({ items }))),
        Effect.forkScoped
      )
    })
  )
}
