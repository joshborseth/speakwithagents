import { Schema } from "effect"
import { EventGroup, EventLog } from "effect/eventlog"
import { ActionReceipt, AgentId, Environment } from "./Domain.ts"

export const SpeechEvents = EventGroup.empty
  .add({
    tag: "UserSaid",
    primaryKey: (p) => p.id,
    payload: Schema.Struct({
      id: Schema.String,
      environment: Environment,
      text: Schema.String,
      targetAgentId: Schema.NullOr(AgentId),
      at: Schema.Number
    })
  })
  .add({
    tag: "HostReplied",
    primaryKey: (p) => p.id,
    payload: Schema.Struct({
      id: Schema.String,
      environment: Environment,
      text: Schema.String,
      at: Schema.Number
    })
  })
  .add({
    tag: "AgentSpoke",
    primaryKey: (p) => p.id,
    payload: Schema.Struct({
      id: Schema.String,
      agentId: AgentId,
      agentName: Schema.String,
      environment: Environment,
      text: Schema.String,
      canExpandMore: Schema.Boolean,
      at: Schema.Number
    })
  })
  .add({
    tag: "ActionExecuted",
    primaryKey: (p) => p.receipt.id,
    payload: Schema.Struct({
      receipt: ActionReceipt
    })
  })

export const SpeechLog = EventLog.schema(SpeechEvents)
