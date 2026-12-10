import { Events } from "@swa/protocol"
import { Effect, Layer } from "effect"
import {
  EventLog,
  EventLogMessage,
  EventLogServerUnencrypted,
  SqlEventLogServerUnencrypted
} from "effect/eventlog"
import { RpcSerialization, RpcServer } from "effect/rpc"

export const storeId = EventLogMessage.StoreId.make("default")

const ServerHandlers = EventLog.group(Events.SpeechEvents, (h) =>
  h
    .handle("UserSaid", ({ payload }) =>
      Effect.logDebug(`[eventlog] UserSaid(${payload.environment}): ${payload.text}`)
    )
    .handle("HostReplied", ({ payload }) =>
      Effect.logDebug(`[eventlog] HostReplied(${payload.environment}): ${payload.text}`)
    )
    .handle("AgentSpoke", ({ payload }) =>
      Effect.logDebug(`[eventlog] AgentSpoke(${payload.agentName}): ${payload.text}`)
    )
    .handle("ActionExecuted", ({ payload }) =>
      Effect.logInfo(`[eventlog] ActionExecuted: ${payload.receipt.summary}`)
    )
)

const AllowLocal = Layer.succeed(EventLogServerUnencrypted.EventLogServerAuthorization, {
  authorizeWrite: () => Effect.void,
  authorizeRead: () => Effect.void,
  authorizeIdentity: () => Effect.void
})

export const EventLogServerLive = RpcServer.layer(EventLogMessage.EventLogRemoteRpcs).pipe(
  Layer.provide(EventLogServerUnencrypted.layerRpcHandlers),
  Layer.provideMerge(ServerHandlers),
  Layer.provideMerge(EventLogServerUnencrypted.layerServer),
  Layer.provide(RpcServer.layerProtocolWebsocket({ path: "/eventlog" })),
  Layer.provide(RpcSerialization.layerNdjson),
  Layer.provide(AllowLocal),
  Layer.provide(EventLogServerUnencrypted.layerStoreMappingStatic({ storeId })),
  Layer.provide(SqlEventLogServerUnencrypted.layerStorage())
)

export const writeSpeech = EventLogServerUnencrypted.makeWrite(Events.SpeechLog)
