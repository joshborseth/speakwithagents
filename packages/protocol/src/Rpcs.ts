import { Schema } from "effect"
import { Rpc, RpcGroup } from "effect/rpc"
import {
  ActionReceipt,
  Agent,
  AgentId,
  AgentNotFound,
  Attention,
  AudioChunk,
  GatewayEvent,
  GatewayUnavailable,
  PeerAgent,
  Presence,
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
 * One spoken utterance over Effect RPC: OpenMic starts a transcription session, PushAudio
 * streams 16kHz PCM frames, CloseMic finishes capture, runs embedded Hex STT, decides whether the
 * words were meant for the agents (`attention`), routes them through the orchestrator (or to
 * `focusAgentId` directly), and emits spoken audio via SubscribeEvents.
 *
 * The app is always listening, so it opens a session for every utterance it hears and, with two
 * gateways, sends the same audio to both. Each gateway answers only what is its own to answer;
 * the `SttResult` says whether it did (`handled`).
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
    clientId: Schema.optionalKey(Schema.String),
    /** How sure the app is that this is meant for the agents. Older apps omit it (`direct`). */
    attention: Schema.optionalKey(Attention),
    /**
     * Whether this gateway answers for the orchestrator. With two gateways the app names one
     * primary; the other only answers utterances that name one of its own agents (or follow its
     * own speech). Older apps omit it (true).
     */
    primary: Schema.optionalKey(Schema.Boolean),
    /** The agents on the app's other gateway, for status reports and to leave their names alone. */
    peers: Schema.optionalKey(Schema.Array(PeerAgent))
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

/**
 * Says how present the user is on one client (the `clientId` it passed to `SubscribeEvents`):
 * `live`, `focus` or `muted`. The gateway acts on the most present client it has: it speaks
 * agent updates as they arrive while one is `live`, only what needs the user while the best is
 * `focus`, and holds everything while all are `muted`. Going from held to `live` gets a short
 * catch-up of what was held. A client's presence is dropped when its last `SubscribeEvents`
 * stream ends. Returns the gateway-wide effective presence. Replaces `SetHandsFree`.
 */
export const SetPresence = Rpc.make("SetPresence", {
  payload: {
    clientId: Schema.String,
    presence: Presence
  },
  success: Schema.Struct({ presence: Presence })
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
  SetPresence,
  ListSpeechHistory
) {}
