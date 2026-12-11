import { Schema } from "effect"
import { EventGroup, EventLog } from "effect/eventlog"
import { ActionReceipt, AgentId, Environment, NotSpokenAttachment } from "./Domain.ts"

/**
 * The gateway's durable transcript, served read-only over `/eventlog`.
 *
 * The gateway writes every event exactly once, at the moment the live `GatewayEvent` stream
 * carries the same thing:
 * - `UserSaid`: a transcribed or typed utterance (live: `HostThinking`).
 * - `HostReplied` / `AgentSpoke`: a spoken utterance (live: `UtteranceStarted`). Their `id` IS
 *   the live `utteranceId`, so a client can de-duplicate a live utterance against its logged copy.
 * - `ActionExecuted`: a zero-confirmation action (live: `ActionExecuted`, same `receipt.id`).
 *
 * Fields marked optional were added after the first release; older entries lack them.
 */
export const UserSaidPayload = Schema.Struct({
  id: Schema.String,
  environment: Environment,
  text: Schema.String,
  targetAgentId: Schema.NullOr(AgentId),
  at: Schema.Number,
  /** "voice" for a transcribed mic session, "typed" for `SendSpokenText`. */
  source: Schema.optionalKey(Schema.Literals(["voice", "typed"]))
})
export type UserSaidPayload = typeof UserSaidPayload.Type

export const HostRepliedPayload = Schema.Struct({
  /** The live `UtteranceStarted.utteranceId`. */
  id: Schema.String,
  environment: Environment,
  text: Schema.String,
  at: Schema.Number,
  canExpandMore: Schema.optionalKey(Schema.Boolean),
  attachments: Schema.optionalKey(Schema.Array(NotSpokenAttachment))
})
export type HostRepliedPayload = typeof HostRepliedPayload.Type

export const AgentSpokePayload = Schema.Struct({
  /** The live `UtteranceStarted.utteranceId`. */
  id: Schema.String,
  agentId: AgentId,
  agentName: Schema.String,
  environment: Environment,
  text: Schema.String,
  canExpandMore: Schema.Boolean,
  at: Schema.Number,
  threadTitle: Schema.optionalKey(Schema.String),
  colorHex: Schema.optionalKey(Schema.String),
  accentHex: Schema.optionalKey(Schema.String),
  attachments: Schema.optionalKey(Schema.Array(NotSpokenAttachment))
})
export type AgentSpokePayload = typeof AgentSpokePayload.Type

export const ActionExecutedPayload = Schema.Struct({
  receipt: ActionReceipt
})
export type ActionExecutedPayload = typeof ActionExecutedPayload.Type

export const SpeechEvents = EventGroup.empty
  .add({ tag: "UserSaid", primaryKey: (p) => p.id, payload: UserSaidPayload })
  .add({ tag: "HostReplied", primaryKey: (p) => p.id, payload: HostRepliedPayload })
  .add({ tag: "AgentSpoke", primaryKey: (p) => p.id, payload: AgentSpokePayload })
  .add({ tag: "ActionExecuted", primaryKey: (p) => p.receipt.id, payload: ActionExecutedPayload })

export const SpeechLog = EventLog.schema(SpeechEvents)

/**
 * One spoken line of the transcript, as returned by the `ListSpeechHistory` RPC. That RPC is the
 * history source for clients whose JS engine has no WebCrypto (the event-log client's sign-in
 * needs Ed25519); clients that have WebCrypto can sync `/eventlog` instead. The payloads are the
 * same schemas the event log stores, so ids line up with live events and logged copies.
 */
export const SpeechHistoryEntry = Schema.Union([
  Schema.TaggedStruct("UserSaid", { payload: UserSaidPayload }),
  Schema.TaggedStruct("HostReplied", { payload: HostRepliedPayload }),
  Schema.TaggedStruct("AgentSpoke", { payload: AgentSpokePayload })
])
export type SpeechHistoryEntry = typeof SpeechHistoryEntry.Type
