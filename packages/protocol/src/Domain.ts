import { Schema } from "effect"

export const AgentId = Schema.String.pipe(Schema.brand("AgentId"))
export type AgentId = typeof AgentId.Type

export const SessionId = Schema.String.pipe(Schema.brand("SessionId"))
export type SessionId = typeof SessionId.Type

export const Environment = Schema.Literals(["personal", "work"])
export type Environment = typeof Environment.Type

export const AgentStatus = Schema.Literals(["idle", "working", "waiting", "done", "error"])
export type AgentStatus = typeof AgentStatus.Type

/**
 * What the app is doing, as one word. The app is always listening unless it is `Muted` or
 * `Offline`; there is no push-to-talk.
 * - `Listening`: the mic is live and nobody is speaking.
 * - `Hearing`: the user is speaking (an utterance is being captured).
 * - `Thinking`: an utterance was accepted and its reply has not started.
 * - `HostSpeaking` / `AgentSpeaking`: the orchestrator or an agent is speaking.
 * - `Muted`: the user put the app on standby; the mic is closed and nothing is spoken.
 */
export const VoicePhase = Schema.Literals([
  "Offline",
  "Muted",
  "Listening",
  "Hearing",
  "Thinking",
  "HostSpeaking",
  "AgentSpeaking"
])
export type VoicePhase = typeof VoicePhase.Type

/**
 * How present the user is, per client. The gateway acts on the most present client it has.
 * - `live`: listening; agent updates are spoken as they arrive.
 * - `focus`: listening; only agents that need the user speak up, the rest waits for "catch me up".
 * - `muted`: not listening and silent; everything waits until the user is back.
 */
export const Presence = Schema.Literals(["live", "focus", "muted"])
export type Presence = typeof Presence.Type

/**
 * How sure the app is that an utterance is meant for the agents.
 * - `direct`: the user explicitly asked to talk (typed text, a test driver). Always handled.
 * - `followUp`: said during the conversation window after this gateway spoke (or over its
 *   speech). Handled without a name, unless it clearly is not meant for the agents.
 * - `ambient`: said out of the blue. Handled only when it names the orchestrator or an agent.
 */
export const Attention = Schema.Literals(["direct", "followUp", "ambient"])
export type Attention = typeof Attention.Type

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
  unheardSummary: Schema.optionalKey(Schema.String),
  /**
   * What the agent is doing right now, or last did, as one short speakable clause ("running
   * the test suite", "finished the login fix"). Never code, paths or ids. Absent when unknown.
   */
  activity: Schema.optionalKey(Schema.String),
  /** What the user last asked this agent for, as one short speakable clause. Absent when unknown. */
  task: Schema.optionalKey(Schema.String)
}) {}

/**
 * An agent that lives on another gateway (the app talks to a Personal and a Work gateway). The
 * app passes these with an utterance so the orchestrator can report on every agent and so a
 * gateway leaves an utterance alone when it names an agent that is not its own. Data only: a
 * gateway never acts on a peer agent.
 */
export class PeerAgent extends Schema.Class<PeerAgent>("swa/PeerAgent")({
  name: Schema.String,
  environment: Environment,
  title: Schema.String,
  projectName: Schema.String,
  status: AgentStatus,
  /** What it is waiting on the user for, when it is. */
  pendingSummary: Schema.optionalKey(Schema.String),
  activity: Schema.optionalKey(Schema.String),
  task: Schema.optionalKey(Schema.String)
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
  durationMs: Schema.Number,
  /**
   * False when the gateway heard words but left them alone (not addressed to it, an echo of its
   * own speech, another device's copy of the same utterance): nothing will be said or done, and
   * `text` is empty so side speech never reaches the app. Absent from older gateways (handled).
   */
  handled: Schema.optionalKey(Schema.Boolean),
  /** Why it was left alone, for logs and tests. */
  ignoredReason: Schema.optionalKey(
    Schema.Literals(["not_addressed", "peer_agent", "not_primary", "echo", "duplicate", "side_speech"])
  )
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
    attachments: Schema.Array(NotSpokenAttachment),
    /**
     * True when nobody asked for this: an agent finished or needs the user, or a catch-up after
     * the user came back. The app plays a soft cue first and never lets it cut off other speech.
     * Absent (false) for a reply to something the user just said.
     */
    unprompted: Schema.optionalKey(Schema.Boolean)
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
  }),
  /**
   * The user asked by voice to change how present they are ("go quiet", "hold updates", "I'm
   * back"). The app applies it (closing the mic for `muted`) and tells every gateway with
   * `SetPresence`.
   */
  Schema.TaggedStruct("PresenceRequested", {
    presence: Presence
  }),
  /**
   * The user asked by voice to see something ("show me", "show the code") or to put it away
   * ("hide it"). `transcript` opens the transcript, where code, diffs and paths that are never
   * spoken can be read; `main` goes back to the orb.
   */
  Schema.TaggedStruct("ViewRequested", {
    view: Schema.Literals(["transcript", "main"])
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
