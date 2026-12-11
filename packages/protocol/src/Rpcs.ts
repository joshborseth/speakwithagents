import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import {
  ActionReceipt,
  Agent,
  AgentId,
  AgentNotFound,
  AudioChunk,
  GatewayEvent,
  GatewayUnavailable,
  SessionId,
  SpeechError,
  SttResult
} from "./Domain.ts"
import { SpeechHistoryEntry } from "./Events.ts"

export const ListAgents = Rpc.make("ListAgents", {
  success: Schema.Array(Agent),
  error: GatewayUnavailable
})

export const SubscribeEvents = Rpc.make("SubscribeEvents", {
  payload: { clientId: Schema.String },
  success: GatewayEvent,
  error: GatewayUnavailable,
  stream: true
})

/**
 * Push-to-talk / hands-free audio input over Effect RPC:
 * OpenMic starts a transcription session, PushAudio streams 16kHz PCM frames,
 * CloseMic finishes capture, runs embedded Hex STT, routes through the T3 Host
 * thread (or targets focusAgentId directly), and emits spoken audio via SubscribeEvents.
 */
export const OpenMic = Rpc.make("OpenMic", {
  payload: {
    sessionId: SessionId,
    focusAgentId: Schema.NullOr(AgentId),
    handsFree: Schema.Boolean,
    /**
     * The `clientId` this app passed to `SubscribeEvents`. When present, `handsFree` updates
     * that client's hands-free state (as `SetHandsFree` does). Older apps omit it.
     */
    clientId: Schema.optionalKey(Schema.String)
  },
  success: SttResult,
  error: SpeechError,
  stream: true
})

/**
 * Turns hands-free on or off for one client (the `clientId` it passed to `SubscribeEvents`)
 * without opening a mic. While any subscribed client has hands-free on, agent updates are
 * spoken as they arrive instead of waiting behind a banner. A client's setting is dropped when
 * its last `SubscribeEvents` stream ends. Returns the gateway-wide effective state.
 */
export const SetHandsFree = Rpc.make("SetHandsFree", {
  payload: {
    clientId: Schema.String,
    enabled: Schema.Boolean
  },
  success: Schema.Struct({ handsFree: Schema.Boolean })
})

export const PushAudio = Rpc.make("PushAudio", {
  payload: {
    sessionId: SessionId,
    chunk: AudioChunk
  },
  error: SpeechError
})

export const CloseMic = Rpc.make("CloseMic", {
  payload: {
    sessionId: SessionId
  },
  error: SpeechError
})

/** Direct text turn (used for testing, accessibility, or typed fallback). */
export const SendSpokenText = Rpc.make("SendSpokenText", {
  payload: {
    text: Schema.String,
    focusAgentId: Schema.NullOr(AgentId)
  },
  success: Schema.Struct({
    accepted: Schema.Boolean,
    receipt: Schema.NullOr(ActionReceipt)
  }),
  error: Schema.Union([AgentNotFound, SpeechError, GatewayUnavailable])
})

/** Silent-tap "More" — expands the last agent utterance without speaking aloud. */
export const RequestMore = Rpc.make("RequestMore", {
  payload: {
    agentId: Schema.NullOr(AgentId)
  },
  success: Schema.Struct({ accepted: Schema.Boolean }),
  error: Schema.Union([AgentNotFound, SpeechError])
})

/** Tap a waiting banner (or ask to hear a waiting agent) to play its summary & question. */
export const HearWaiting = Rpc.make("HearWaiting", {
  payload: {
    agentId: AgentId
  },
  success: Schema.Struct({ accepted: Schema.Boolean }),
  error: Schema.Union([AgentNotFound, SpeechError])
})

/** Barge-in / immediate interrupt: stops TTS playback and optionally interrupts an active T3 run. */
export const Interrupt = Rpc.make("Interrupt", {
  payload: {
    agentId: Schema.NullOr(AgentId),
    interruptThread: Schema.Boolean
  },
  success: Schema.Struct({
    interrupted: Schema.Boolean,
    receipt: Schema.NullOr(ActionReceipt)
  }),
  error: GatewayUnavailable
})

/** Direct voice/UI approval or question answer (zero confirmation). */
export const RespondPending = Rpc.make("RespondPending", {
  payload: {
    agentId: AgentId,
    requestId: Schema.String,
    kind: Schema.Literals(["approval", "user_input"]),
    decision: Schema.Literals(["accept", "decline"]),
    answer: Schema.NullOr(Schema.String),
    heardText: Schema.String
  },
  success: ActionReceipt,
  error: Schema.Union([AgentNotFound, GatewayUnavailable])
})

export const Speak = Rpc.make("Speak", {
  payload: {
    voice: Schema.String,
    lang: Schema.Literals(["en-us", "en-gb"]),
    text: Schema.String
  },
  success: AudioChunk,
  error: SpeechError,
  stream: true
})

/**
 * The most recent spoken lines (`UserSaid`, `HostReplied`, `AgentSpoke`; never `ActionExecuted`)
 * from this gateway's event log, oldest first. `limit` defaults to 200 and is clamped to 1..500.
 * For clients that cannot use `/eventlog` (no WebCrypto, e.g. Hermes).
 */
export const ListSpeechHistory = Rpc.make("ListSpeechHistory", {
  payload: { limit: Schema.optionalKey(Schema.Int) },
  success: Schema.Array(SpeechHistoryEntry),
  error: GatewayUnavailable
})

export class GatewayRpcs extends RpcGroup.make(
  ListAgents,
  SubscribeEvents,
  OpenMic,
  PushAudio,
  CloseMic,
  SendSpokenText,
  RequestMore,
  HearWaiting,
  Interrupt,
  RespondPending,
  Speak,
  SetHandsFree,
  ListSpeechHistory
) {}
