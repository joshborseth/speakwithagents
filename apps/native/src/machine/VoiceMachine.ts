import {
  ActionReceipt,
  Agent,
  AgentId,
  type Environment,
  GatewayEvent,
  HOST_MOVEMENT,
  HOST_PERSONA,
  type MovementSignature,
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
import type { NativeCallError } from "../services/NativeModule.ts"
import { SpeechHistory } from "../services/SpeechHistory.ts"
import { Nocturne, phaseLabel } from "../theme/Nocturne.ts"
import { needsYou } from "./Attention.ts"
import { DEMO_AGENTS, DEMO_TRANSCRIPT } from "./DemoData.ts"
import { CUE_HANGOVER, makeMicUplink, type MicOutcome, type MicUplink, SPEECH_TAIL_HANGOVER } from "./MicUplink.ts"
import { appendLine, mergeHistory } from "./Transcript.ts"

export { needsYou } from "./Attention.ts"
export { DEMO_AGENTS, DEMO_TRANSCRIPT } from "./DemoData.ts"

export const VoiceState = State({
  Idle: {},
  Listening: {},
  Thinking: {},
  HostSpeaking: {},
  AgentSpeaking: {},
  Waiting: {},
  HandsFree: {},
  Offline: {}
})
export type VoiceState = typeof VoiceState.Type

export const VoiceEvent = Event({
  PressedTalk: {},
  ReleasedTalk: {},
  ToggledHandsFree: {},
  FocusedAgent: { agentId: Schema.NullOr(AgentId) },
  GatewayEventReceived: { event: GatewayEvent },
  /** The current utterance finished playing (or, in demo mode, its pretend playback did). */
  PlaybackEnded: {},
  /** Native playback ended by itself (`SWAPlaybackEnded`): played out, or cut by the system. */
  NativePlaybackEnded: { reason: Schema.Literals(["drained", "interrupted", "deviceChanged"]) },
  /** In hands-free, the user started talking over the agent; `sessionId` is the session now open for it. */
  HandsFreeBargeIn: { sessionId: SessionId },
  RequestedMore: { agentId: Schema.NullOr(AgentId) },
  TappedWaitingBanner: { agentId: AgentId },
  /** Approve / decline / pick an answer from the waiting banner, without speaking. */
  RespondedPending: {
    agentId: AgentId,
    decision: Schema.Literals(["accept", "decline"]),
    answer: Schema.NullOr(Schema.String)
  },
  /** The gateway transcribed a mic session to nothing, or failed to. */
  NothingHeard: { sessionId: SessionId, reason: Schema.NullOr(Schema.String) },
  /** The gateway transcribed a mic session to words (it routes them next). */
  MicHeard: { sessionId: SessionId },
  /** A mic session couldn't open (no gateway for it), or the gateway couldn't route what it heard. */
  MicFailed: { sessionId: SessionId, stage: Schema.Literals(["open", "route"]), reason: Schema.String },
  /** The app went to the background (`active: false`) or came back. */
  ForegroundChanged: { active: Schema.Boolean },
  /** Approving or answering from the banner failed: put the agent back as it was. */
  PendingResponseFailed: { previous: Agent, optimisticAtMs: Schema.Number, message: Schema.String },
  /** Re-check whether a resting session should show Waiting (on start). */
  RecheckedAttention: {},
  /** No reply came while Thinking. */
  ReplyTimedOut: {},
  /** A call the user made failed; say so in the caption. */
  ActionFailed: { message: Schema.String },
  /** Lines from the gateways' event logs: history, and what the other device heard. */
  HistoryReceived: { items: Schema.Array(TranscriptItem) },
  ConnectionChanged: { connected: Schema.Boolean },
  ClearedReceipt: { receiptId: Schema.String },
  SessionReset: { mode: Schema.Literals(["demo", "live", "none"]), connected: Schema.Boolean }
})
export type VoiceEvent = typeof VoiceEvent.Type

export interface VoiceSnapshot {
  readonly phase: VoicePhase
  readonly focusedAgentId: AgentId | null
  readonly agents: ReadonlyArray<Agent>
  readonly transcript: ReadonlyArray<TranscriptItem>
  readonly activeReceipt: ActionReceipt | null
  readonly activeSpeaker: {
    readonly kind: "host" | "agent" | "you" | "offline"
    readonly agentId: AgentId | null
    readonly name: string
    readonly threadTitle: string
    readonly environment: Environment | "both" | "offline"
    readonly colorHex: string
    readonly accentHex: string
    readonly movement: MovementSignature
  }
  readonly caption: string
  readonly canExpandMore: boolean
  readonly waitingBannerAgentId: AgentId | null
  readonly bargeInCount: number
  readonly handsFree: boolean
  readonly connected: boolean
}

/**
 * What the session talks to: `demo` plays seeded fake agents and replies by
 * itself, `live` follows the gateway, and `none` is an empty session waiting
 * for the user to configure a gateway or pick demo.
 */
export type SessionMode = "demo" | "live" | "none"

export class VoiceTiming extends Context.Service<VoiceTiming, {
  readonly think: Duration.Input
  readonly speak: Duration.Input
  readonly receiptDuration: Duration.Input
  /**
   * The speaking phase normally ends on native's "playback drained" event.
   * If that never comes, it ends this long after the estimated end of the audio.
   */
  readonly playbackFallbackTail: Duration.Input
  /** How long a released mic waits for the microphone's last chunk. */
  readonly micFinalGrace: Duration.Input
}>()("swa/VoiceTiming") {
  static readonly layer = Layer.succeed(VoiceTiming, {
    think: "600 millis",
    speak: "1500 millis",
    receiptDuration: "3 seconds",
    playbackFallbackTail: "2 seconds",
    micFinalGrace: "600 millis"
  })
}

/** How long Thinking waits for a reply before giving up (effect-machine timeouts can't read services). */
const REPLY_TIMEOUT: Duration.Input = "90 seconds"

const OFFLINE_CAPTION = "Gateway unreachable. Retrying connection…"
const CONNECTING_CAPTION = "Connecting to your gateway…"
const IDLE_CAPTION = "Hold to talk. The host routes it."

interface InternalContext {
  readonly agents: ReadonlyArray<Agent>
  readonly transcript: ReadonlyArray<TranscriptItem>
  readonly activeReceipt: ActionReceipt | null
  readonly focusedAgentId: AgentId | null
  readonly waitingBannerAgentId: AgentId | null
  /** The utterance whose audio plays; audio of any other is dropped (barge-in). */
  readonly activeUtteranceId: string | null
  /** When the queued audio of the active utterance will have played. */
  readonly playbackEndsAtMs: number
  /** The gateway has sent all of the active utterance (`UtteranceEnded`). */
  readonly utteranceEnded: boolean
  readonly activeSessionId: SessionId | null
  /** The released mic session whose transcription Thinking waits for. */
  readonly awaitingSessionId: SessionId | null
  readonly handsFree: boolean
  readonly connected: boolean
  readonly bargeInCount: number
  readonly activeSpeaker: VoiceSnapshot["activeSpeaker"]
  readonly caption: string
  readonly canExpandMore: boolean
  readonly offlineCaption: string
}

const hostSpeaker = (): VoiceSnapshot["activeSpeaker"] => ({
  kind: "host",
  agentId: null,
  name: HOST_PERSONA.name,
  threadTitle: "Routes you to the right agent",
  environment: "both",
  colorHex: HOST_PERSONA.colorHex,
  accentHex: HOST_PERSONA.accentHex,
  movement: HOST_MOVEMENT
})

const youSpeaker = (focusAgent: Agent | undefined): VoiceSnapshot["activeSpeaker"] => ({
  kind: "you",
  agentId: focusAgent?.id ?? null,
  name: "You",
  threadTitle: focusAgent ? `To ${focusAgent.persona.name}` : "Auto routing",
  environment: focusAgent?.environment ?? "both",
  colorHex: Nocturne.colors.you,
  accentHex: Nocturne.colors.youAccent,
  movement: HOST_MOVEMENT
})

const agentSpeaker = (agent: Agent): VoiceSnapshot["activeSpeaker"] => ({
  kind: "agent",
  agentId: agent.id,
  name: agent.persona.name,
  threadTitle: agent.title,
  environment: agent.environment,
  colorHex: agent.persona.colorHex,
  accentHex: agent.persona.accentHex,
  movement: agent.persona.movement
})

const offlineSpeaker = (): VoiceSnapshot["activeSpeaker"] => ({
  kind: "offline",
  agentId: null,
  name: "Disconnected",
  threadTitle: "Gateway unreachable",
  environment: "offline",
  colorHex: Nocturne.colors.offline,
  accentHex: Nocturne.colors.offline,
  movement: HOST_MOVEMENT
})


/**
 * Native's `drained` counts only once the gateway has sent the whole
 * utterance and near the estimated end: native already ignores gaps under
 * 250 ms, but a drain from before this utterance's audio was queued can still
 * arrive after it (native events and the socket are separate channels).
 */
const DRAIN_SLACK_MS = 500

const buildSnapshot = (phase: VoicePhase, ctx: InternalContext): VoiceSnapshot => {
  const focusAgent = ctx.focusedAgentId
    ? ctx.agents.find((a) => a.id === ctx.focusedAgentId)
    : undefined
  const waitingAgent =
    (ctx.waitingBannerAgentId
      ? ctx.agents.find((a) => a.id === ctx.waitingBannerAgentId && needsYou(a))
      : undefined) ??
      ctx.agents.find(needsYou)

  let speaker = ctx.activeSpeaker
  let caption = ctx.caption

  if (phase === "Offline") {
    speaker = offlineSpeaker()
    caption = ctx.offlineCaption
  } else if (phase === "Listening") {
    speaker = youSpeaker(focusAgent)
    if (!caption) {
      caption = focusAgent ? `Listening for ${focusAgent.persona.name}…` : "Listening…"
    }
  } else if (phase === "HandsFree") {
    speaker = youSpeaker(focusAgent)
    if (!caption) caption = "Speak naturally. Updates play automatically."
  } else if (phase === "Idle") {
    speaker = focusAgent ? agentSpeaker(focusAgent) : hostSpeaker()
    if (!caption) {
      caption = focusAgent
        ? `Hold to talk directly to ${focusAgent.persona.name}.`
        : IDLE_CAPTION
    }
  } else if (phase === "Waiting" && waitingAgent) {
    // An agent the user picked stays on stage; the banner names the waiting one.
    speaker = agentSpeaker(focusAgent ?? waitingAgent)
    if (!caption) caption = `Tap the banner above to hear ${waitingAgent.persona.name}.`
  }

  return {
    phase,
    focusedAgentId: ctx.focusedAgentId,
    agents: ctx.agents,
    transcript: ctx.transcript,
    activeReceipt: ctx.activeReceipt,
    activeSpeaker: speaker,
    caption,
    canExpandMore: ctx.canExpandMore,
    waitingBannerAgentId: waitingAgent?.id ?? null,
    bargeInCount: ctx.bargeInCount,
    handsFree: ctx.handsFree,
    connected: ctx.connected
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
): ReadonlyArray<Agent> => {
  const others = current.filter((a) => a.environment !== environment)
  return [...others, ...incoming]
}

/** Milliseconds of audio in a PCM16 mono chunk. */
const chunkMs = (chunk: { readonly pcm16: Uint8Array; readonly sampleRate: number }) =>
  chunk.sampleRate > 0 ? (chunk.pcm16.byteLength / 2 / chunk.sampleRate) * 1000 : 0

interface MachineRuntimeDeps {
  readonly audio: Context.Service.Shape<typeof AudioBridge>
  readonly feedback: Context.Service.Shape<typeof FeedbackService>
  readonly liveActivity: Context.Service.Shape<typeof LiveActivityService>
  readonly hotkey: Context.Service.Shape<typeof GlobalHotkeyService>
  readonly gateway: Context.Service.Shape<typeof GatewayClient>
  readonly timing: Context.Service.Shape<typeof VoiceTiming>
  readonly mic: MicUplink
  readonly newSessionId: Effect.Effect<SessionId>
  readonly modeRef: Ref.Ref<SessionMode>
  readonly scope: Scope.Scope
  readonly store: SubscriptionRef.SubscriptionRef<InternalContext>
  readonly snapshotsRef: SubscriptionRef.SubscriptionRef<VoiceSnapshot>
  /** The receipt's 3-second clear timer. */
  readonly receiptTimer: Ref.Ref<Fiber.Fiber<void> | null>
  /** The timer that ends the speaking phase once the utterance's audio has played. */
  readonly playbackTimer: Ref.Ref<Fiber.Fiber<void> | null>
  readonly sendSelf: (event: VoiceEvent) => Effect.Effect<void>
}

class VoiceRuntime extends Context.Service<VoiceRuntime, MachineRuntimeDeps>()("swa/VoiceRuntime") {}

/** Runs `effect` in the background (gateway calls), so the machine never waits on the network. */
const background = <A, E>(effect: Effect.Effect<A, E>) =>
  VoiceRuntime.use((rt) => Effect.forkIn(Effect.ignore(effect), rt.scope).pipe(Effect.asVoid))

/** Sends `event` to the machine after `delay`, replacing the timer in `slot`. */
const scheduleSelf = (
  slot: (rt: MachineRuntimeDeps) => Ref.Ref<Fiber.Fiber<void> | null>,
  delay: Duration.Input,
  event: VoiceEvent
) =>
  VoiceRuntime.use((rt) =>
    Effect.gen(function*() {
      const previous = yield* Ref.getAndSet(slot(rt), null)
      if (previous !== null) yield* Fiber.interrupt(previous)
      const fiber = yield* Effect.sleep(delay).pipe(Effect.andThen(rt.sendSelf(event)), Effect.forkIn(rt.scope))
      yield* Ref.set(slot(rt), fiber)
    })
  )

const cancelTimer = (slot: (rt: MachineRuntimeDeps) => Ref.Ref<Fiber.Fiber<void> | null>) =>
  VoiceRuntime.use((rt) =>
    Ref.getAndSet(slot(rt), null).pipe(
      Effect.flatMap((fiber) => (fiber === null ? Effect.void : Fiber.interrupt(fiber)))
    )
  )

const publishSnapshot = (phase: VoicePhase) =>
  Effect.gen(function*() {
    const rt = yield* VoiceRuntime
    const ctx = yield* SubscriptionRef.get(rt.store)
    const snap = buildSnapshot(phase, ctx)
    yield* SubscriptionRef.set(rt.snapshotsRef, snap)

    // Hands-free listens while it rests, and while an agent speaks with the
    // stricter barge-in thresholds (the agent's voice is echo-cancelled).
    const speaking = phase === "HostSpeaking" || phase === "AgentSpeaking"
    yield* rt.mic.setVoiceActivation(
      ctx.handsFree && (phase === "HandsFree" || speaking)
        ? { focusAgentId: ctx.focusedAgentId, handsFree: true, bargeIn: speaking }
        : null
    )

    const waitingAgents = snap.agents.filter(needsYou)
    const primaryWaiting =
      (snap.waitingBannerAgentId
        ? waitingAgents.find((a) => a.id === snap.waitingBannerAgentId)
        : undefined) ?? waitingAgents[0]

    yield* rt.liveActivity.sync({
      phase: snap.phase,
      speakerName: snap.activeSpeaker.name,
      threadTitle: snap.activeSpeaker.threadTitle,
      environment: snap.activeSpeaker.environment,
      colorHex: snap.activeSpeaker.colorHex,
      waitingCount: waitingAgents.length,
      waitingAgentName: primaryWaiting?.persona.name ?? null
    })

    yield* rt.hotkey.updateMenuBar({
      waitingCount: waitingAgents.length,
      status: phaseLabel(snap.phase),
      colorHex: snap.activeSpeaker.colorHex,
      handsFree: snap.handsFree,
      waitingAgents: waitingAgents.map((a) => ({
        id: a.id,
        name: a.persona.name,
        thread: a.title,
        environment: a.environment,
        colorHex: a.persona.colorHex
      }))
    })
  })

const updateStore = (f: (s: InternalContext) => InternalContext) =>
  VoiceRuntime.use((rt) => SubscriptionRef.update(rt.store, f))

const getStore = VoiceRuntime.use((rt) => SubscriptionRef.get(rt.store))

/** Shows a one-off message in the caption and stays in `state`. */
const say = <S extends { readonly _tag: VoicePhase }>(state: S, caption: string) =>
  Effect.gen(function*() {
    yield* updateStore((s) => ({ ...s, caption }))
    yield* publishSnapshot(state._tag)
    return state
  })

/** What to say when the microphone didn't start. Nothing when a later press overtook it. */
const micUnavailableCaption = (error: NativeCallError) =>
  error.code === "CANCELLED"
    ? ""
    : error.code === "MIC_PERMISSION_DENIED" || /permission/i.test(error.message)
    ? "Microphone access is off. Turn it on in Settings to talk."
    : `Couldn't start the microphone: ${error.message}`

/**
 * Starts the microphone and a mic session. On failure (permission denied)
 * it returns the message instead.
 */
const startListening = Effect.gen(function*() {
  const rt = yield* VoiceRuntime
  // Native sends audio as soon as the microphone runs, before `startCapture`
  // resolves: the uplink keeps it for the session opened below.
  yield* rt.mic.arm
  const started = yield* Effect.result(rt.audio.startCapture)
  if (started._tag === "Failure") {
    yield* rt.mic.disarm
    return micUnavailableCaption(started.failure)
  }
  const ctx = yield* SubscriptionRef.get(rt.store)
  const sessionId = yield* rt.newSessionId
  yield* rt.mic.start({ sessionId, focusAgentId: ctx.focusedAgentId, handsFree: ctx.handsFree })
  yield* SubscriptionRef.update(rt.store, (s) => ({ ...s, activeSessionId: sessionId, caption: "" }))
  return null
})

/** Back to rest: hands-free (microphone on again), Waiting while an agent waits, or Idle. */
const settle = Effect.gen(function*() {
  const rt = yield* VoiceRuntime
  const ctx = yield* SubscriptionRef.get(rt.store)
  if (ctx.handsFree) {
    const started = yield* Effect.result(rt.audio.startCapture)
    if (started._tag === "Failure") {
      yield* SubscriptionRef.update(rt.store, (s) => ({
        ...s,
        handsFree: false,
        caption: micUnavailableCaption(started.failure)
      }))
      yield* background(rt.gateway.setHandsFree(false))
      return VoiceState.Idle
    }
    return VoiceState.HandsFree
  }
  // A waiting agent keeps its banner up until it is heard or answered.
  return ctx.agents.some(needsYou) ? VoiceState.Waiting : VoiceState.Idle
})

const transitionTo = <S extends { readonly _tag: VoicePhase }>(next: S) =>
  Effect.as(publishSnapshot(next._tag), next)

const isResting = (state: { readonly _tag: string }) => state._tag === "Idle" || state._tag === "Waiting"

/**
 * Idle or Waiting, from whether an agent needs the user now. Agents waiting
 * at launch, after a reconnect or in a snapshot get their banner; Waiting with
 * nobody left waiting goes back to Idle.
 */
const rest = Effect.gen(function*() {
  const ctx = yield* getStore
  const waiting = ctx.agents.filter(needsYou)
  if (waiting.length === 0) return VoiceState.Idle
  yield* updateStore((s) => ({
    ...s,
    waitingBannerAgentId: waiting.some((a) => a.id === s.waitingBannerAgentId) ? s.waitingBannerAgentId : waiting[0]!.id,
    // The idle hint ("Hold to talk…") would sit under the banner; Waiting has its own.
    caption: s.caption === IDLE_CAPTION ? "" : s.caption
  }))
  return VoiceState.Waiting
})

/** Ends push-to-talk: the rest of the audio goes out, the session closes, Thinking waits for the reply. */
const releaseTalk = Effect.gen(function*() {
  const rt = yield* VoiceRuntime
  const ctx = yield* SubscriptionRef.get(rt.store)
  const focusAgent = ctx.focusedAgentId
    ? ctx.agents.find((a) => a.id === ctx.focusedAgentId)
    : undefined

  yield* rt.audio.stopCapture
  yield* rt.mic.finish
  yield* rt.feedback.thinkingPulse
  yield* SubscriptionRef.update(rt.store, (s) => ({
    ...s,
    activeSessionId: null,
    awaitingSessionId: s.activeSessionId,
    activeSpeaker: {
      ...hostSpeaker(),
      threadTitle: focusAgent ? `Routing to ${focusAgent.persona.name}` : "Routing across threads"
    },
    caption: focusAgent
      ? `Routing to ${focusAgent.persona.name} · ${focusAgent.title}`
      : "Routing across threads…"
  }))
  return yield* transitionTo(VoiceState.Thinking)
})

/** What a failed mic session says. */
const micFailedCaption = (stage: "open" | "route", reason: string) =>
  stage === "open" ? `Couldn't reach the gateway: ${reason}` : `That didn't go through: ${reason}`

/** The push-to-talk session ended while the button was still held: drop it and say why. */
const abandonListening = (caption: string) =>
  Effect.gen(function*() {
    const rt = yield* VoiceRuntime
    yield* rt.audio.stopCapture
    yield* rt.mic.cancel
    yield* updateStore((s) => ({ ...s, activeSessionId: null, caption }))
    return yield* transitionTo(yield* settle)
  })

/** Shows a receipt for 3 seconds with the confirm tick. */
const showReceipt = (receipt: ActionReceipt) =>
  Effect.gen(function*() {
    const rt = yield* VoiceRuntime
    // The same receipt arrives as the RPC's reply and as the gateway's broadcast.
    if ((yield* SubscriptionRef.get(rt.store)).activeReceipt?.id === receipt.id) return
    yield* rt.feedback.actionConfirmTick
    yield* SubscriptionRef.update(rt.store, (s) => ({ ...s, activeReceipt: receipt }))
    yield* scheduleSelf((r) => r.receiptTimer, rt.timing.receiptDuration, VoiceEvent.ClearedReceipt({ receiptId: receipt.id }))
  })

/** The utterance's audio has played: back to hands-free (if on), Waiting or Idle. */
const endSpeaking = Effect.gen(function*() {
  const rt = yield* VoiceRuntime
  yield* cancelTimer((r) => r.playbackTimer)
  // The last of the agent's voice still rings in the room for a moment.
  yield* rt.mic.suppress(SPEECH_TAIL_HANGOVER)
  yield* updateStore((s) => ({ ...s, activeUtteranceId: null, playbackEndsAtMs: 0, utteranceEnded: false, caption: "" }))
  return yield* transitionTo(yield* settle)
})

const isSpeaking = (state: { readonly _tag: string }) => state._tag === "HostSpeaking" || state._tag === "AgentSpeaking"

export const voiceMachine = Machine.make({
  state: VoiceState,
  event: VoiceEvent,
  initial: VoiceState.Idle
})
  // Barge-in: pressing talk while Host or Agent is speaking cuts the audio at once and listens.
  .on([VoiceState.HostSpeaking, VoiceState.AgentSpeaking], VoiceEvent.PressedTalk, ({ state }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      const ctx = yield* SubscriptionRef.get(rt.store)
      yield* rt.audio.stopPlayback
      yield* rt.feedback.bargeInSnap
      yield* cancelTimer((r) => r.playbackTimer)
      // Late audio of the cut utterance is dropped from here on.
      yield* SubscriptionRef.update(rt.store, (s) => ({
        ...s,
        activeUtteranceId: null,
        playbackEndsAtMs: 0,
        bargeInCount: s.bargeInCount + 1
      }))
      const failed = yield* startListening
      // The new session's `OpenMic` already barged in on its own gateway; an
      // `Interrupt` there after it would drop the reply. Stop the others.
      const sessionId = failed === null ? (yield* getStore).activeSessionId ?? undefined : undefined
      yield* background(rt.gateway.interrupt({
        agentId: ctx.activeSpeaker.agentId,
        interruptThread: false,
        exceptMicSession: sessionId
      }))
      if (failed !== null) return yield* say(yield* settle, failed)
      return yield* transitionTo(VoiceState.Listening)
    }).pipe(Effect.withSpan("voice.bargeIn", { attributes: { from: state._tag } })))
  // Normal press-to-talk from Idle, Waiting, HandsFree, or Thinking.
  .on(
    [VoiceState.Idle, VoiceState.Waiting, VoiceState.HandsFree, VoiceState.Thinking],
    VoiceEvent.PressedTalk,
    ({ state }) =>
      Effect.gen(function*() {
        const rt = yield* VoiceRuntime
        yield* rt.feedback.pressToTalkTick
        const failed = yield* startListening
        if (failed !== null) return yield* say(state, failed)
        return yield* transitionTo(VoiceState.Listening)
      }).pipe(Effect.withSpan("voice.pressTalk"))
  )
  // Release talk -> stop mic, send the rest of the audio and close the session, enter Thinking.
  .on(VoiceState.Listening, VoiceEvent.ReleasedTalk, () => releaseTalk)
  // The session ended while the button is still held (the system ended the
  // capture): words were heard, so wait for the reply as on release.
  .on(VoiceState.Listening, VoiceEvent.MicHeard, ({ event, state }) =>
    Effect.gen(function*() {
      if ((yield* getStore).activeSessionId !== event.sessionId) return state
      return yield* releaseTalk
    }))
  // Nothing (or no transcription) came of the held session: say so now, not after release.
  .on(VoiceState.Listening, VoiceEvent.NothingHeard, ({ event, state }) =>
    Effect.gen(function*() {
      if ((yield* getStore).activeSessionId !== event.sessionId) return state
      return yield* abandonListening(
        event.reason === null ? "I didn't catch that. Hold to talk and try again." : `Couldn't transcribe that: ${event.reason}`
      )
    }))
  // A mic session that couldn't open or whose words couldn't be routed: leave at once with the reason.
  .on(
    [VoiceState.Listening, VoiceState.Thinking, VoiceState.HandsFree],
    VoiceEvent.MicFailed,
    ({ event, state }) =>
      Effect.gen(function*() {
        const ctx = yield* getStore
        const caption = micFailedCaption(event.stage, event.reason)
        switch (state._tag) {
          case "Listening":
            return ctx.activeSessionId === event.sessionId ? yield* abandonListening(caption) : state
          case "Thinking":
            // A hands-free utterance's Thinking (from `HostThinking`) has no awaited session.
            if (ctx.awaitingSessionId !== null && ctx.awaitingSessionId !== event.sessionId) return state
            yield* updateStore((s) => ({ ...s, awaitingSessionId: null }))
            return yield* say(yield* settle, caption)
          default:
            return yield* say(state, caption)
        }
      })
  )
  // The utterance's audio has played -> hands-free (if on) or Idle.
  .on([VoiceState.HostSpeaking, VoiceState.AgentSpeaking], VoiceEvent.PlaybackEnded, () => endSpeaking)
  .on([VoiceState.HostSpeaking, VoiceState.AgentSpeaking], VoiceEvent.NativePlaybackEnded, ({ event, state }) =>
    Effect.gen(function*() {
      // The system cut the sound (a call, headphones unplugged): the utterance is over.
      if (event.reason !== "drained") return yield* endSpeaking
      const ctx = yield* getStore
      const now = yield* Clock.currentTimeMillis
      if (!ctx.utteranceEnded || now < ctx.playbackEndsAtMs - DRAIN_SLACK_MS) return state
      return yield* endSpeaking
    }))
  // Hands-free barge-in: the user talks over the agent. Cut the voice at once;
  // MicUplink is already opening the session for what they're saying.
  .on([VoiceState.HostSpeaking, VoiceState.AgentSpeaking], VoiceEvent.HandsFreeBargeIn, ({ event }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      const ctx = yield* SubscriptionRef.get(rt.store)
      yield* rt.audio.stopPlayback
      yield* cancelTimer((r) => r.playbackTimer)
      yield* SubscriptionRef.update(rt.store, (s) => ({
        ...s,
        activeUtteranceId: null,
        playbackEndsAtMs: 0,
        utteranceEnded: false,
        bargeInCount: s.bargeInCount + 1,
        caption: ""
      }))
      // No snap sound here: it would land in the recording of what the user is saying.
      // The session's `OpenMic` barged in on its own gateway; only the others get `Interrupt`.
      yield* background(rt.gateway.interrupt({
        agentId: ctx.activeSpeaker.agentId,
        interruptThread: false,
        exceptMicSession: event.sessionId
      }))
      return yield* transitionTo(VoiceState.HandsFree)
    }).pipe(Effect.withSpan("voice.handsFreeBargeIn")))
  // The gateway heard nothing in the last mic session.
  .on(VoiceState.Thinking, VoiceEvent.NothingHeard, ({ event, state }) =>
    Effect.gen(function*() {
      const ctx = yield* getStore
      if (ctx.awaitingSessionId !== event.sessionId) return state
      yield* updateStore((s) => ({
        ...s,
        awaitingSessionId: null,
        caption: event.reason === null
          ? "I didn't catch that. Hold to talk and try again."
          : `Couldn't transcribe that: ${event.reason}`
      }))
      return yield* transitionTo(yield* settle)
    }))
  .on(VoiceState.Thinking, VoiceEvent.ReplyTimedOut, () =>
    Effect.gen(function*() {
      yield* updateStore((s) => ({
        ...s,
        awaitingSessionId: null,
        caption: "No reply yet. You'll hear a chime when the agent has an update."
      }))
      return yield* transitionTo(yield* settle)
    }))
  .timeout(VoiceState.Thinking, {
    duration: REPLY_TIMEOUT,
    event: VoiceEvent.ReplyTimedOut
  })
  // Hands-free toggle from any online state. It follows `handsFree`, not the
  // phase: turning it off while an agent speaks lets the agent finish.
  .on(
    [
      VoiceState.Idle,
      VoiceState.Waiting,
      VoiceState.HandsFree,
      VoiceState.Thinking,
      VoiceState.HostSpeaking,
      VoiceState.AgentSpeaking
    ],
    VoiceEvent.ToggledHandsFree,
    ({ state }) =>
      Effect.gen(function*() {
        const rt = yield* VoiceRuntime
        const ctx = yield* SubscriptionRef.get(rt.store)
        if (ctx.handsFree) {
          yield* rt.audio.stopCapture
          yield* rt.mic.setVoiceActivation(null)
          yield* SubscriptionRef.update(rt.store, (s) => ({ ...s, handsFree: false, caption: "" }))
          yield* background(rt.gateway.setHandsFree(false))
          // Back to rest: Waiting (with its banner) when an agent is waiting.
          return yield* transitionTo(state._tag === "HandsFree" ? yield* settle : state)
        }
        yield* rt.feedback.pressToTalkTick
        const started = yield* Effect.result(rt.audio.startCapture)
        if (started._tag === "Failure") return yield* say(state, micUnavailableCaption(started.failure))
        yield* SubscriptionRef.update(rt.store, (s) => ({ ...s, handsFree: true, caption: "" }))
        yield* background(rt.gateway.setHandsFree(true))
        return yield* transitionTo(isSpeaking(state) ? state : VoiceState.HandsFree)
      })
  )
  // Focus a specific agent (or null for Auto / Host routes).
  .onAny(VoiceEvent.FocusedAgent, ({ event, state }) =>
    Effect.gen(function*() {
      yield* updateStore((s) => ({
        ...s,
        focusedAgentId: event.agentId,
        caption: state._tag === "Idle" ? "" : s.caption
      }))
      return yield* transitionTo(state)
    }))
  // Silent-tap "More": expands detail WITHOUT opening the microphone or entering Listening.
  .onAny(VoiceEvent.RequestedMore, ({ event, state }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      const ctx = yield* SubscriptionRef.get(rt.store)
      const targetId = event.agentId ?? ctx.activeSpeaker.agentId ?? ctx.focusedAgentId
      const demo = (yield* Ref.get(rt.modeRef)) === "demo"
      // Demo mode has no gateway: it answers below by itself.
      if (!demo) {
        yield* background(
          rt.gateway.requestMore(targetId).pipe(
            Effect.catch((error) => rt.sendSelf(VoiceEvent.ActionFailed({ message: `Couldn't get more: ${error.reason}` })))
          )
        )
      }

      if (demo) {
        const targetAgent = (targetId ? ctx.agents.find((a) => a.id === targetId) : undefined) ??
          ctx.agents.find((a) => a.persona.id === "george") ??
          ctx.agents[0]
        const expandedText = targetAgent?.persona.id === "george"
          ? "Tokens are now signed payloads instead of random hex. Existing sessions migrate on first request, so nobody is logged out. Staging hasn't run yet."
          : `Expanded details for ${targetAgent?.persona.name ?? "Host"}: all checks verified and ready for your decision.`
        const now = yield* Clock.currentTimeMillis
        const item = new TranscriptItem({
          id: `tx-more-${now}`,
          speaker: targetAgent ? "agent" : "host",
          agentId: targetAgent?.id ?? null,
          agentName: targetAgent?.persona.name ?? HOST_PERSONA.name,
          threadTitle: targetAgent?.title ?? "Detail",
          environment: targetAgent?.environment ?? null,
          colorHex: targetAgent?.persona.colorHex ?? HOST_PERSONA.colorHex,
          text: expandedText,
          canExpandMore: false,
          attachments: [],
          timestampMs: now
        })
        yield* SubscriptionRef.update(rt.store, (s) => ({
          ...s,
          transcript: appendLine(s.transcript, item),
          caption: expandedText,
          canExpandMore: false
        }))
        yield* publishSnapshot(state._tag)
      }
      return state
    }))
  // Tapping the floating waiting banner asks the gateway to play the waiting agent's prompt.
  .onAny(VoiceEvent.TappedWaitingBanner, ({ event, state }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      if (state._tag === "Offline" || state._tag === "Listening") return state
      const ctx = yield* SubscriptionRef.get(rt.store)
      const agent = ctx.agents.find((a) => a.id === event.agentId)
      if (isSpeaking(state)) {
        yield* rt.audio.stopPlayback
        yield* cancelTimer((r) => r.playbackTimer)
      }
      // Demo mode has no gateway: its Thinking task plays the agent's prompt.
      if ((yield* Ref.get(rt.modeRef)) !== "demo") {
        yield* background(
          rt.gateway.hearWaiting(event.agentId).pipe(
            Effect.catch((error) =>
              rt.sendSelf(VoiceEvent.ActionFailed({
                message: `Couldn't play ${agent?.persona.name ?? "the agent"}: ${error.reason}`
              }))
            )
          )
        )
      }
      yield* SubscriptionRef.update(rt.store, (s) => ({
        ...s,
        focusedAgentId: event.agentId,
        waitingBannerAgentId: event.agentId,
        activeUtteranceId: null,
        activeSpeaker: agent ? agentSpeaker(agent) : s.activeSpeaker,
        caption: agent?.unheardSummary ?? agent?.pending?.summary ?? `Listening to ${agent?.persona.name ?? "agent"}…`
      }))
      return yield* transitionTo(VoiceState.Thinking)
    }))
  // Approve / decline / answer from the banner: no spoken confirmation, a 3-second receipt.
  .onAny(VoiceEvent.RespondedPending, ({ event, state }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      if (state._tag === "Offline") return state
      const ctx = yield* SubscriptionRef.get(rt.store)
      const agent = ctx.agents.find((a) => a.id === event.agentId)
      const pending = agent?.pending
      if (agent === undefined || pending === null || pending === undefined) return state
      const heardText = event.answer ?? (event.decision === "accept" ? "Approve" : "Decline")
      const now = yield* Clock.currentTimeMillis
      // Shown as handled at once; a held reply is heard with it, so it goes too.
      const { unheardSummary: _heard, ...handled } = agent
      const resolved = new Agent({
        ...handled,
        status: "working",
        pending: null,
        updatedAtMs: now
      })
      yield* SubscriptionRef.update(rt.store, (s) => ({
        ...s,
        agents: upsertAgent(s.agents, resolved),
        waitingBannerAgentId: s.waitingBannerAgentId === agent.id ? null : s.waitingBannerAgentId,
        caption: ""
      }))
      if ((yield* Ref.get(rt.modeRef)) === "demo") {
        yield* showReceipt(
          new ActionReceipt({
            id: `rcpt-demo-${now}`,
            kind: pending.kind === "approval" ? "approved" : "answered",
            summary: pending.kind === "approval"
              ? `${event.decision === "accept" ? "Approved" : "Declined"} · ${agent.title}`
              : `Answered “${heardText}” · ${agent.title}`,
            heardText,
            agentId: agent.id,
            agentName: agent.persona.name,
            environment: agent.environment,
            timestampMs: now
          })
        )
      } else {
        yield* background(
          rt.gateway.respondPending({
            agentId: agent.id,
            requestId: pending.requestId,
            kind: pending.kind,
            decision: event.decision,
            answer: event.answer,
            heardText
          }).pipe(
            Effect.matchEffect({
              onSuccess: (receipt) =>
                rt.sendSelf(VoiceEvent.GatewayEventReceived({ event: { _tag: "ActionExecuted", receipt } })),
              onFailure: (error) =>
                rt.sendSelf(VoiceEvent.PendingResponseFailed({
                  previous: agent,
                  optimisticAtMs: now,
                  message: `Couldn't answer ${agent.persona.name}: ${error.reason}`
                }))
            })
          )
        )
      }
      const stillWaiting = ctx.agents.some((a) => a.id !== agent.id && needsYou(a))
      return yield* transitionTo(state._tag === "Waiting" && !stillWaiting ? yield* settle : state)
    }))
  // The banner's answer didn't reach the agent: it is waiting again, unless the gateway has said otherwise since.
  .onAny(VoiceEvent.PendingResponseFailed, ({ event, state }) =>
    Effect.gen(function*() {
      yield* updateStore((s) => {
        const current = s.agents.find((a) => a.id === event.previous.id)
        const untouched = current !== undefined && current.pending === null &&
          current.updatedAtMs === event.optimisticAtMs
        return untouched ? { ...s, agents: upsertAgent(s.agents, event.previous) } : s
      })
      return yield* say(isResting(state) ? yield* rest : state, event.message)
    }))
  .on([VoiceState.Idle, VoiceState.Waiting], VoiceEvent.RecheckedAttention, () =>
    Effect.gen(function*() {
      return yield* transitionTo(yield* rest)
    }))
  // Background: a held push-to-talk can't be released there, so it is sent as it is.
  // Foreground: sockets may have died meanwhile; check them and refresh the agents.
  .onAny(VoiceEvent.ForegroundChanged, ({ event, state }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      if (!event.active) return state._tag === "Listening" ? yield* releaseTalk : state
      if ((yield* Ref.get(rt.modeRef)) === "live") yield* background(rt.gateway.resync)
      return state
    }))
  // A call the user made failed: say so, and don't sit in Thinking waiting for a reply that won't come.
  .onAny(VoiceEvent.ActionFailed, ({ event, state }) =>
    Effect.gen(function*() {
      if (state._tag !== "Thinking") return yield* say(state, event.message)
      yield* updateStore((s) => ({ ...s, awaitingSessionId: null }))
      return yield* say(yield* settle, event.message)
    }))
  .onAny(VoiceEvent.HistoryReceived, ({ event, state }) =>
    Effect.gen(function*() {
      yield* updateStore((s) => ({ ...s, transcript: mergeHistory(s.transcript, event.items) }))
      return yield* transitionTo(state)
    }))
  // Connection status changes. Only a live session follows the gateway.
  .onAny(VoiceEvent.ConnectionChanged, ({ event, state }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      if ((yield* Ref.get(rt.modeRef)) !== "live") return state
      if (!event.connected) {
        if (state._tag !== "Offline") {
          yield* rt.audio.stopCapture
          yield* rt.audio.stopPlayback
          yield* rt.mic.cancel
          yield* cancelTimer((r) => r.playbackTimer)
        }
        yield* SubscriptionRef.update(rt.store, (s) => ({
          ...s,
          connected: false,
          activeUtteranceId: null,
          activeSessionId: null,
          awaitingSessionId: null,
          // Still connecting for the first time keeps its caption; a lost connection says so.
          offlineCaption: s.connected ? OFFLINE_CAPTION : s.offlineCaption
        }))
        return yield* transitionTo(VoiceState.Offline)
      }
      yield* SubscriptionRef.update(rt.store, (s) => ({ ...s, connected: true }))
      return yield* transitionTo(state._tag === "Offline" ? yield* settle : state)
    }))
  // Switching between demo, live and no gateway at runtime starts a fresh session.
  .onAny(VoiceEvent.SessionReset, ({ event }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      yield* rt.audio.stopCapture
      yield* rt.audio.stopPlayback
      yield* rt.mic.cancel
      yield* cancelTimer((r) => r.receiptTimer)
      yield* cancelTimer((r) => r.playbackTimer)
      // The fresh session starts with hands-free off: the client must stop re-sending it on.
      if ((yield* getStore).handsFree) yield* background(rt.gateway.setHandsFree(false))
      yield* Ref.set(rt.modeRef, event.mode)
      yield* SubscriptionRef.set(rt.store, initialContextFor(event.mode, event.connected))
      return yield* transitionTo(event.mode === "live" && !event.connected ? VoiceState.Offline : yield* rest)
    }))
  // Clear 3-second action receipt once its timer expires.
  .onAny(VoiceEvent.ClearedReceipt, ({ event, state }) =>
    Effect.gen(function*() {
      yield* updateStore((s) => s.activeReceipt?.id === event.receiptId ? { ...s, activeReceipt: null } : s)
      return yield* transitionTo(state)
    }))
  // Inbound gateway events.
  .onAny(VoiceEvent.GatewayEventReceived, ({ event: { event: gw }, state }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime

      switch (gw._tag) {
        case "AgentsSnapshot": {
          yield* updateStore((s) => ({ ...s, agents: mergeEnvironmentAgents(s.agents, gw.environment, gw.agents) }))
          return yield* transitionTo(isResting(state) ? yield* rest : state)
        }

        case "AgentUpdated": {
          const before = (yield* getStore).agents.find((a) => a.id === gw.agent.id)
          const nowNeeds = needsYou(gw.agent)
          yield* updateStore((s) => ({
            ...s,
            agents: upsertAgent(s.agents, gw.agent),
            // Heard, answered, withdrawn or timed out (here or on the other device): its banner goes.
            waitingBannerAgentId: !nowNeeds && s.waitingBannerAgentId === gw.agent.id ? null : s.waitingBannerAgentId
          }))
          // A reply the gateway holds unheard: chime and banner, like a question
          // (questions get theirs from `AgentWaiting`).
          if (
            nowNeeds && gw.agent.status !== "waiting" && gw.agent.unheardSummary !== undefined &&
            (before === undefined || !needsYou(before))
          ) {
            yield* rt.feedback.waitingChime(gw.agent.environment)
            const takeOver = state._tag === "Idle" || state._tag === "Waiting"
            yield* updateStore((s) => ({
              ...s,
              waitingBannerAgentId: gw.agent.id,
              ...(takeOver ? { activeSpeaker: agentSpeaker(gw.agent), caption: "" } : {})
            }))
            return yield* transitionTo(takeOver ? VoiceState.Waiting : state)
          }
          if (state._tag === "Waiting" && !(yield* getStore).agents.some(needsYou)) {
            yield* updateStore((s) => ({ ...s, caption: "" }))
          }
          return yield* transitionTo(isResting(state) ? yield* rest : state)
        }

        case "AgentWaiting": {
          yield* rt.feedback.waitingChime(gw.chime)
          const takeOver = state._tag === "Idle" || state._tag === "Waiting"
          yield* updateStore((s) => ({
            ...s,
            agents: upsertAgent(s.agents, gw.agent),
            waitingBannerAgentId: gw.agent.id,
            ...(takeOver ? { activeSpeaker: agentSpeaker(gw.agent), caption: gw.spokenPrompt } : {})
          }))
          return yield* transitionTo(takeOver ? VoiceState.Waiting : state)
        }

        case "HostThinking": {
          const now = yield* Clock.currentTimeMillis
          // Words from another device on this gateway: its barge-in already cut
          // what this device was playing, so stop here too.
          if (isSpeaking(state)) {
            yield* rt.audio.stopPlayback
            yield* cancelTimer((r) => r.playbackTimer)
            yield* updateStore((s) => ({ ...s, activeUtteranceId: null, playbackEndsAtMs: 0, utteranceEnded: false }))
          }
          yield* updateStore((s) => {
            // `targetHint` is the focused agent's id: say its name.
            const target = gw.targetHint ? s.agents.find((a) => a.id === gw.targetHint)?.persona.name ?? "the agent" : null
            const heard = gw.heardText.trim()
            const userTurn = heard.length > 0
              ? new TranscriptItem({
                // The logged `UserSaid` id, when the gateway sends it, so history dedupes by id.
                id: gw.userSaidId ?? `tx-you-${now}`,
                speaker: "you",
                agentId: s.focusedAgentId,
                agentName: "You",
                threadTitle: "",
                environment: null,
                colorHex: Nocturne.colors.you,
                text: heard,
                canExpandMore: false,
                attachments: [],
                timestampMs: now
              })
              : null
            return {
              ...s,
              transcript: userTurn ? appendLine(s.transcript, userTurn) : s.transcript,
              ...(state._tag === "Listening" ? {} : {
                awaitingSessionId: null,
                activeSpeaker: {
                  ...hostSpeaker(),
                  threadTitle: target !== null ? `Routing to ${target}` : "Routing across threads"
                },
                caption: target !== null ? `Routing to ${target}` : `“${gw.heardText}”`
              })
            }
          })
          // The other device's speech must not cut off this one's open microphone.
          return yield* transitionTo(state._tag === "Listening" || state._tag === "Offline" ? state : VoiceState.Thinking)
        }

        case "UtteranceStarted": {
          const now = yield* Clock.currentTimeMillis
          const item = new TranscriptItem({
            id: gw.utteranceId,
            speaker: gw.speaker,
            agentId: gw.agentId,
            agentName: gw.agentName,
            threadTitle: gw.threadTitle,
            environment: gw.environment,
            colorHex: gw.colorHex,
            text: gw.text,
            canExpandMore: gw.canExpandMore,
            attachments: gw.attachments,
            timestampMs: now
          })
          // While the user talks (or offline) the line is kept but not played.
          if (state._tag === "Listening" || state._tag === "Offline") {
            yield* updateStore((s) => ({ ...s, transcript: appendLine(s.transcript, item) }))
            return yield* transitionTo(state)
          }
          yield* cancelTimer((r) => r.playbackTimer)
          // One voice at a time: a new utterance (from either gateway) replaces
          // the one playing, whose late audio is then dropped by id.
          if (isSpeaking(state)) yield* rt.audio.stopPlayback
          yield* updateStore((s) => ({
            ...s,
            activeUtteranceId: gw.utteranceId,
            playbackEndsAtMs: now,
            utteranceEnded: false,
            awaitingSessionId: null,
            transcript: appendLine(s.transcript, item),
            activeSpeaker: {
              kind: gw.speaker,
              agentId: gw.agentId,
              name: gw.agentName,
              threadTitle: gw.threadTitle,
              environment: gw.environment,
              colorHex: gw.colorHex,
              accentHex: gw.accentHex,
              movement: gw.movement
            },
            caption: gw.text,
            canExpandMore: gw.canExpandMore
          }))
          return yield* transitionTo(gw.speaker === "host" ? VoiceState.HostSpeaking : VoiceState.AgentSpeaking)
        }

        case "UtteranceAudio": {
          const ctx = yield* getStore
          // Only the current utterance plays: audio still arriving for one the user cut off is dropped.
          if (!isSpeaking(state) || ctx.activeUtteranceId !== gw.utteranceId) return state
          yield* rt.audio.playPcmChunk(gw.chunk)
          const now = yield* Clock.currentTimeMillis
          yield* updateStore((s) => ({
            ...s,
            playbackEndsAtMs: Math.max(now, s.playbackEndsAtMs) + chunkMs(gw.chunk)
          }))
          return state
        }

        case "UtteranceEnded": {
          const ctx = yield* getStore
          if (!isSpeaking(state) || (ctx.activeUtteranceId !== null && ctx.activeUtteranceId !== gw.utteranceId)) {
            return state
          }
          // The gateway sends the whole utterance faster than it plays. The
          // speaking phase (and barge-in with it) lasts until native says the
          // audio has played (`PlaybackDrained`); this timer is the fallback.
          const now = yield* Clock.currentTimeMillis
          const remaining = Math.max(0, ctx.playbackEndsAtMs - now)
          yield* updateStore((s) => ({ ...s, utteranceEnded: true }))
          yield* scheduleSelf(
            (r) => r.playbackTimer,
            Duration.sum(Duration.millis(remaining), Duration.fromInputUnsafe(rt.timing.playbackFallbackTail)),
            VoiceEvent.PlaybackEnded
          )
          return state
        }

        case "ActionExecuted": {
          yield* showReceipt(gw.receipt)
          return yield* transitionTo(state)
        }
      }
    }))
  // Demo-mode Thinking -> Speaking task (no-op outside demo mode).
  .spawn(
    VoiceState.Thinking,
    ({ self }) =>
      Effect.gen(function*() {
        const rt = yield* VoiceRuntime
        if ((yield* Ref.get(rt.modeRef)) !== "demo") return
        yield* Effect.sleep(rt.timing.think)
        const ctx = yield* SubscriptionRef.get(rt.store)
        const target = (ctx.focusedAgentId ? ctx.agents.find((a) => a.id === ctx.focusedAgentId) : undefined) ??
          ctx.agents.find((a) => a.persona.id === "george") ??
          ctx.agents[0]
        const utteranceId = `demo-utt-${yield* Clock.currentTimeMillis}`
        const event: GatewayEvent = target
          ? {
            _tag: "UtteranceStarted",
            utteranceId,
            speaker: "agent",
            agentId: target.id,
            agentName: target.persona.name,
            threadTitle: target.title,
            environment: target.environment,
            colorHex: target.persona.colorHex,
            accentHex: target.persona.accentHex,
            movement: target.persona.movement,
            text: target.pending?.summary ??
              `This is ${target.persona.name}. ${target.title} is moving smoothly — say “more” if you want the full diff.`,
            canExpandMore: true,
            attachments: []
          }
          : {
            _tag: "UtteranceStarted",
            utteranceId,
            speaker: "host",
            agentId: null,
            agentName: HOST_PERSONA.name,
            threadTitle: "Update ready",
            environment: "work",
            colorHex: HOST_PERSONA.colorHex,
            accentHex: HOST_PERSONA.accentHex,
            movement: HOST_MOVEMENT,
            text: "George finished the auth refactor. Want his summary?",
            canExpandMore: false,
            attachments: []
          }
        yield* self.send(VoiceEvent.GatewayEventReceived({ event }))
      }),
    { name: "demo-thinking-reply" }
  )
  // Demo-mode Speaking -> PlaybackEnded task.
  .spawn(
    [VoiceState.HostSpeaking, VoiceState.AgentSpeaking],
    ({ self }) =>
      Effect.gen(function*() {
        const rt = yield* VoiceRuntime
        if ((yield* Ref.get(rt.modeRef)) !== "demo") return
        yield* Effect.sleep(rt.timing.speak)
        yield* self.send(VoiceEvent.PlaybackEnded)
      }),
    { name: "demo-playback-end" }
  )

const initialContextFor = (mode: SessionMode, connected: boolean): InternalContext => {
  const seedAgents = mode === "demo" ? DEMO_AGENTS : []
  const seedTranscript = mode === "demo" ? DEMO_TRANSCRIPT : []
  const initialWaiting = seedAgents.find((a) => a.persona.id === "george" && needsYou(a)) ??
    seedAgents.find(needsYou)
  return {
    agents: seedAgents,
    transcript: seedTranscript,
    activeReceipt: null,
    focusedAgentId: null,
    waitingBannerAgentId: initialWaiting?.id ?? null,
    activeUtteranceId: null,
    playbackEndsAtMs: 0,
    utteranceEnded: false,
    activeSessionId: null,
    awaitingSessionId: null,
    handsFree: false,
    connected: mode !== "live" || connected,
    bargeInCount: 0,
    activeSpeaker: hostSpeaker(),
    caption: IDLE_CAPTION,
    canExpandMore: seedTranscript.some((t) => t.canExpandMore),
    offlineCaption: CONNECTING_CAPTION
  }
}

const makeVoiceSessionEffect = (initialMode: SessionMode) =>
  Effect.gen(function*() {
    const audio = yield* AudioBridge
    const rawFeedback = yield* FeedbackService
    const liveActivity = yield* LiveActivityService
    const hotkey = yield* GlobalHotkeyService
    const gateway = yield* GatewayClient
    const timing = yield* VoiceTiming
    const scope = yield* Effect.scope

    const initialContext = initialContextFor(initialMode, true)
    const modeRef = yield* Ref.make<SessionMode>(initialMode)

    const store = yield* SubscriptionRef.make(initialContext)
    const snapshotsRef = yield* SubscriptionRef.make(buildSnapshot("Idle", initialContext))
    const receiptTimer = yield* Ref.make<Fiber.Fiber<void> | null>(null)
    const playbackTimer = yield* Ref.make<Fiber.Fiber<void> | null>(null)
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
      finalGrace: timing.micFinalGrace,
      onBargeIn: (sessionId) => sendSelf(VoiceEvent.HandsFreeBargeIn({ sessionId })),
      onOutcome: (outcome: MicOutcome) => {
        switch (outcome._tag) {
          case "Heard":
            return sendSelf(VoiceEvent.MicHeard({ sessionId: outcome.sessionId }))
          case "NothingHeard":
            return sendSelf(VoiceEvent.NothingHeard({ sessionId: outcome.sessionId, reason: outcome.reason }))
          case "Failed":
            return sendSelf(VoiceEvent.MicFailed({
              sessionId: outcome.sessionId,
              stage: outcome.stage,
              reason: outcome.reason
            }))
        }
      }
    })

    // Every cue the app plays mutes the hands-free speech detector briefly,
    // so its own tick or chime can't open a mic session.
    const cue = <E>(effect: Effect.Effect<void, E>) => Effect.andThen(mic.suppress(CUE_HANGOVER), effect)
    const feedback: Context.Service.Shape<typeof FeedbackService> = {
      pressToTalkTick: cue(rawFeedback.pressToTalkTick),
      bargeInSnap: cue(rawFeedback.bargeInSnap),
      waitingChime: (env) => cue(rawFeedback.waitingChime(env)),
      thinkingPulse: cue(rawFeedback.thinkingPulse),
      actionConfirmTick: cue(rawFeedback.actionConfirmTick)
    }

    const actor = yield* Machine.scoped(Machine.spawn(voiceMachine)).pipe(
      Effect.provideService(VoiceRuntime, {
        audio,
        feedback,
        liveActivity,
        hotkey,
        gateway,
        timing,
        mic,
        newSessionId,
        modeRef,
        scope,
        store,
        snapshotsRef,
        receiptTimer,
        playbackTimer,
        sendSelf
      })
    )
    yield* Ref.set(sendSelfRef, (event) => actor.send(event))
    yield* actor.start
    // Agents seeded as waiting (demo) show their banner from the start.
    yield* actor.send(VoiceEvent.RecheckedAttention)

    // Wire inbound gateway events into the machine.
    yield* gateway.events.pipe(
      Stream.runForEach((event) => actor.send(VoiceEvent.GatewayEventReceived({ event }))),
      Effect.forkScoped
    )

    // Wire gateway connection changes into the machine.
    yield* gateway.connections.pipe(
      Stream.runForEach((status) =>
        actor.send(
          VoiceEvent.ConnectionChanged({
            connected: status.personalConnected || status.workConnected
          })
        )
      ),
      Effect.forkScoped
    )

    // Wire the Mac menu bar and global hotkey into the machine.
    yield* hotkey.hotkeyEvents.pipe(
      Stream.runForEach((ev) => {
        switch (ev._tag) {
          case "TalkDown":
            return actor.send(VoiceEvent.PressedTalk)
          case "TalkUp":
            return actor.send(VoiceEvent.ReleasedTalk)
          case "SetHandsFree":
            // The menu's switch says what it now shows; only a change toggles.
            return SubscriptionRef.get(store).pipe(
              Effect.flatMap((ctx) =>
                ev.enabled === null || ev.enabled !== ctx.handsFree
                  ? actor.send(VoiceEvent.ToggledHandsFree)
                  : Effect.void
              )
            )
          case "SelectAgent":
            return actor.send(VoiceEvent.FocusedAgent({ agentId: ev.agentId }))
          case "OpenWindow":
          case "OpenSettings":
            return Effect.void
        }
      }),
      Effect.forkScoped
    )

    // Native: playback ended by itself.
    yield* audio.playbackEnded.pipe(
      Stream.runForEach((reason) => actor.send(VoiceEvent.NativePlaybackEnded({ reason }))),
      Effect.forkScoped
    )

    // Captured microphone audio goes to the open mic session (or the hands-free endpointer).
    yield* audio.pcmChunks.pipe(
      Stream.runForEach((captured) => mic.offer(captured.chunk, captured.rms)),
      Effect.forkScoped
    )

    // Let forked stream subscribers attach to their PubSubs before callers emit events.
    yield* Effect.yieldNow
    yield* Effect.yieldNow

    const snapshots = SubscriptionRef.changes(snapshotsRef)

    return {
      send: (event: VoiceEvent) => actor.send(event),
      reset: (mode: SessionMode) =>
        gateway.currentStatus.pipe(
          Effect.flatMap((status) =>
            actor.send(VoiceEvent.SessionReset({
              mode,
              connected: status.personal._tag === "Connected" || status.work._tag === "Connected"
            }))
          )
        ),
      mode: Ref.get(modeRef),
      snapshot: SubscriptionRef.get(snapshotsRef),
      states: Stream.concat(Stream.fromEffect(actor.snapshot), actor.changes),
      snapshots,
      agents: snapshots.pipe(Stream.map((s) => s.agents)),
      transcript: snapshots.pipe(Stream.map((s) => s.transcript)),
      receipt: snapshots.pipe(Stream.map((s) => s.activeReceipt))
    }
  })

/**
 * VoiceSession service exposing the `effect-machine` actor and reactive streams
 * for `effect/ui` Commands and Subscriptions. `reset` switches it between demo,
 * live and no gateway at runtime.
 */
export class VoiceSession extends Context.Service<VoiceSession, {
  readonly send: (event: VoiceEvent) => Effect.Effect<void>
  readonly reset: (mode: SessionMode) => Effect.Effect<void>
  readonly mode: Effect.Effect<SessionMode>
  readonly snapshot: Effect.Effect<VoiceSnapshot>
  readonly states: Stream.Stream<VoiceState>
  readonly snapshots: Stream.Stream<VoiceSnapshot>
  readonly agents: Stream.Stream<ReadonlyArray<Agent>>
  readonly transcript: Stream.Stream<ReadonlyArray<TranscriptItem>>
  readonly receipt: Stream.Stream<ActionReceipt | null>
}>()("swa/VoiceSession") {
  /** Starts empty, for the app: `GatewaySettings` picks demo or live once settings load. */
  static readonly layer = Layer.effect(VoiceSession, makeVoiceSessionEffect("none")).pipe(
    Layer.provide(VoiceTiming.layer)
  )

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
