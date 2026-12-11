import { Events } from "@swa/protocol"
import { Effect, Layer } from "effect"
import {
  EventLogMessage,
  EventLogServerUnencrypted,
  SqlEventLogServerUnencrypted
} from "effect/eventlog"
import { RpcSerialization, RpcServer } from "effect/rpc"

export const storeId = EventLogMessage.StoreId.make("default")

/**
 * The event-log store (SQLite, in the gateway's database) and the server-side writer.
 * Shared by the `/eventlog` route and `SpeechJournal`.
 */
export const EventLogStoreLive = EventLogServerUnencrypted.layerServer.pipe(
  Layer.provideMerge(SqlEventLogServerUnencrypted.layerStorage())
)

/**
 * `/eventlog` is read-only for clients: the gateway is the only writer (through
 * `SpeechJournal`, which does not pass through this check). Reads and identities are allowed
 * because the route sits behind `GatewayAuthMiddleware`, which already required the token.
 */
const ReadOnlyForClients = Layer.succeed(EventLogServerUnencrypted.EventLogServerAuthorization, {
  authorizeWrite: ({ publicKey, storeId }) =>
    Effect.fail(
      new EventLogServerUnencrypted.EventLogServerAuthError({
        reason: "Forbidden",
        publicKey,
        storeId,
        message: "The speech log is written by the gateway only"
      })
    ),
  authorizeRead: () => Effect.void,
  authorizeIdentity: () => Effect.void
})

/**
 * The `/eventlog` WebSocket route serving `Events.SpeechLog`. It uses SchemaBinary framing, not
 * NDJSON: the event-log protocol carries `Transferable.Uint8Array` fields (the auth challenge,
 * signatures, entry data) that do not survive JSON. Clients must use
 * `RpcSerialization.layerSchemaBinary()`.
 */
export const EventLogRouteLive = RpcServer.layer(EventLogMessage.EventLogRemoteRpcs).pipe(
  Layer.provide(EventLogServerUnencrypted.layerRpcHandlers),
  Layer.provide(RpcServer.layerProtocolWebsocket({ path: "/eventlog" })),
  Layer.provide(RpcSerialization.layerSchemaBinary()),
  Layer.provide(ReadOnlyForClients),
  Layer.provide(EventLogServerUnencrypted.layerStoreMappingStatic({ storeId }))
)

export const writeSpeech = EventLogServerUnencrypted.makeWrite(Events.SpeechLog)
