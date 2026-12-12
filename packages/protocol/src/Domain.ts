import { Schema } from "effect"

export const AgentId = Schema.String.pipe(Schema.brand("AgentId"))
export type AgentId = typeof AgentId.Type

export const SessionId = Schema.String.pipe(Schema.brand("SessionId"))
export type SessionId = typeof SessionId.Type

export const Environment = Schema.Literals(["personal", "work"])
export type Environment = typeof Environment.Type

export const AgentStatus = Schema.Literals(["idle", "working", "waiting", "done", "error"])
export type AgentStatus = typeof AgentStatus.Type

export const VoicePhase = Schema.Literals([
  "Idle",
  "Listening",
  "Thinking",
  "HostSpeaking",
  "AgentSpeaking",
  "Waiting",
  "HandsFree",
  "Offline"
])
export type VoicePhase = typeof VoicePhase.Type

/**
 * Per-agent creature movement signature for the Nocturne Living Tangle.
 * Distinct physical feel per voice persona (not just color).
 */
export class MovementSignature extends Schema.Class<MovementSignature>("swa/MovementSignature")({
  id: Schema.String,
  /** Breathing tempo multiplier (e.g. 0.78 = heavy slow breath, 1.35 = quick alert breath). */
  breathRate: Schema.Number,
  /** Radial tightness of the fiber tangle (0.86 = coiled tight, 1.04 = slightly looser). */
  tightness: Schema.Number,
  /** Synaptic spark cadence multiplier. */
  sparkRate: Schema.Number,
  /** Frequency & amplitude of involuntary nerve micro-twitches (0.3..1.4). */
  twitchiness: Schema.Number,
  /** Filament curvature / writhing speed multiplier. */
  writheSpeed: Schema.Number
}) {}

export class Persona extends Schema.Class<Persona>("swa/Persona")({
  id: Schema.String,
  name: Schema.String,
  kokoroVoice: Schema.String,
  lang: Schema.Literals(["en-us", "en-gb"]),
  colorHex: Schema.String,
  accentHex: Schema.String,
  movement: MovementSignature
}) {}

export class PendingQuestion extends Schema.Class<PendingQuestion>("swa/PendingQuestion")({
  requestId: Schema.String,
  kind: Schema.Literals(["approval", "user_input"]),
  /** Safe to show and speak: an approval's is "Wants to <action>", never the raw request. */
  summary: Schema.String,
  options: Schema.Array(Schema.String),
  /** An approval's raw request (the agent's command or path, untrusted): shown, never spoken. */
  detail: Schema.optional(Schema.String)
}) {}

export class Agent extends Schema.Class<Agent>("swa/Agent")({
  id: AgentId,
  projectId: Schema.String,
  projectName: Schema.String,
  title: Schema.String,
  environment: Environment,
  persona: Persona,
  status: AgentStatus,
  pending: Schema.NullOr(PendingQuestion),
  hasMoreDetail: Schema.Boolean,
  updatedAtMs: Schema.Number,
  /**
   * Spoken text of a reply or question this agent has not been heard on yet (a pending
   * delivery the gateway keeps durably, across restarts). `HearWaiting` plays exactly this.
   * Absent when nothing is waiting to be heard, and always absent from older gateways.
   */
  unheardSummary: Schema.optionalKey(Schema.String)
}) {}

/**
 * 3-second receipt displayed when a zero-confirmation voice action executes.
 */
export class ActionReceipt extends Schema.Class<ActionReceipt>("swa/ActionReceipt")({
  id: Schema.String,
  kind: Schema.Literals(["approved", "answered", "interrupted", "sent", "started"]),
  summary: Schema.String,
  heardText: Schema.String,
  agentId: Schema.NullOr(AgentId),
  agentName: Schema.String,
  environment: Environment,
  timestampMs: Schema.Number
}) {}

export class NotSpokenAttachment extends Schema.Class<NotSpokenAttachment>("swa/NotSpokenAttachment")({
  kind: Schema.Literals(["diff", "paths", "code"]),
  label: Schema.String,
  body: Schema.String
}) {}

export class TranscriptItem extends Schema.Class<TranscriptItem>("swa/TranscriptItem")({
  id: Schema.String,
  speaker: Schema.Literals(["you", "host", "agent"]),
  agentId: Schema.NullOr(AgentId),
  agentName: Schema.String,
  threadTitle: Schema.String,
  environment: Schema.NullOr(Environment),
  colorHex: Schema.String,
  text: Schema.String,
  canExpandMore: Schema.Boolean,
  attachments: Schema.Array(NotSpokenAttachment),
  timestampMs: Schema.Number
}) {}

export class AudioChunk extends Schema.Class<AudioChunk>("swa/AudioChunk")({
  seq: Schema.Int,
  /** 16-bit signed little-endian mono PCM bytes. */
  pcm16: Schema.Uint8Array,
  sampleRate: Schema.Int,
  final: Schema.Boolean
}) {}

export class SttResult extends Schema.Class<SttResult>("swa/SttResult")({
  text: Schema.String,
  partial: Schema.Boolean,
  durationMs: Schema.Number
}) {}

export const GatewayEvent = Schema.Union([
  Schema.TaggedStruct("AgentsSnapshot", {
    environment: Environment,
    agents: Schema.Array(Agent)
  }),
  Schema.TaggedStruct("AgentUpdated", {
    agent: Agent,
    /** Why the agent changed. Optional: older gateways never send it. */
    reason: Schema.optionalKey(Schema.Literals(["run_settled", "needs_input", "input_resolved"])),
    /** 1-3 sentence spoken summary of the agent's latest reply (set when a run settles). */
    spokenSummary: Schema.optionalKey(Schema.String)
  }),
  Schema.TaggedStruct("AgentWaiting", {
    agent: Agent,
    chime: Environment,
    spokenPrompt: Schema.String
  }),
  Schema.TaggedStruct("HostThinking", {
    heardText: Schema.String,
    targetHint: Schema.NullOr(Schema.String),
    /**
     * The `id` of the `UserSaid` event-log entry for this same utterance, so a client can
     * de-duplicate the live "you said" line against its logged copy. Older gateways omit it.
     */
    userSaidId: Schema.optionalKey(Schema.String)
  }),
  Schema.TaggedStruct("UtteranceStarted", {
    utteranceId: Schema.String,
    speaker: Schema.Literals(["host", "agent"]),
    agentId: Schema.NullOr(AgentId),
    agentName: Schema.String,
    threadTitle: Schema.String,
    environment: Environment,
    colorHex: Schema.String,
    accentHex: Schema.String,
    movement: MovementSignature,
    text: Schema.String,
    canExpandMore: Schema.Boolean,
    attachments: Schema.Array(NotSpokenAttachment)
  }),
  Schema.TaggedStruct("UtteranceAudio", {
    utteranceId: Schema.String,
    chunk: AudioChunk
  }),
  Schema.TaggedStruct("UtteranceEnded", {
    utteranceId: Schema.String
  }),
  Schema.TaggedStruct("ActionExecuted", {
    receipt: ActionReceipt
  })
])
export type GatewayEvent = typeof GatewayEvent.Type

export class AgentNotFound extends Schema.TaggedError<AgentNotFound>()("AgentNotFound", {
  agentId: AgentId
}) {}

export class GatewayUnavailable extends Schema.TaggedError<GatewayUnavailable>()("GatewayUnavailable", {
  reason: Schema.String
}) {}

export class SpeechError extends Schema.TaggedError<SpeechError>()("SpeechError", {
  stage: Schema.Literals(["stt", "tts", "host"]),
  reason: Schema.String
}) {}
