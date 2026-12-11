import { Events, GatewayUnavailable } from "@swa/protocol"
import { Context, Effect, Layer, Schema } from "effect"
import { SchemaBinary } from "effect/encoding"
import { SqlClient } from "effect/sql"
import { storeId } from "./EventLogServerLayer.ts"

export const DEFAULT_HISTORY_LIMIT = 200
export const MAX_HISTORY_LIMIT = 500

/** `limit` defaults to 200 and is clamped to 1..500. */
export const clampHistoryLimit = (limit: number | undefined): number =>
  Math.min(MAX_HISTORY_LIMIT, Math.max(1, Math.trunc(limit ?? DEFAULT_HISTORY_LIMIT)))

const SPEECH_TAGS = ["UserSaid", "HostReplied", "AgentSpoke"] as const
type SpeechTag = typeof SPEECH_TAGS[number]

/** The codec `Event.make` builds for each payload (`SchemaBinary.toCodec(payload)`), i.e. how it was written. */
const decoders = {
  UserSaid: Schema.decodeUnknownEffect(SchemaBinary.toCodec(Events.UserSaidPayload)),
  HostReplied: Schema.decodeUnknownEffect(SchemaBinary.toCodec(Events.HostRepliedPayload)),
  AgentSpoke: Schema.decodeUnknownEffect(SchemaBinary.toCodec(Events.AgentSpokePayload))
}

const isSpeechTag = (event: string): event is SpeechTag => (SPEECH_TAGS as ReadonlyArray<string>).includes(event)

/**
 * Reads the most recent spoken lines back from the event log, for the `ListSpeechHistory` RPC
 * (clients without WebCrypto cannot sign in to `/eventlog`).
 *
 * The event-log server's `Storage` only offers a sequence-ordered stream from a start sequence,
 * with no "latest N" read, so this queries its SQLite table (`effect_events`, written by
 * `SqlEventLogServerUnencrypted`) directly and decodes each payload with the same
 * `payloadSchemaBinary` codec the event log used to write it. A row that does not decode is
 * skipped with a warning rather than failing the whole history.
 */
export class SpeechHistory extends Context.Service<SpeechHistory, {
  /** The most recent `limit` (clamped) speech entries, oldest first. */
  readonly recent: (limit?: number) => Effect.Effect<ReadonlyArray<Events.SpeechHistoryEntry>, GatewayUnavailable>
}>()("swa/SpeechHistory") {}

export const SpeechHistoryLive: Layer.Layer<SpeechHistory, never, SqlClient.SqlClient> = Layer.effect(
  SpeechHistory,
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient

    const decodeRow = (row: { readonly event: string; readonly payload: Uint8Array }) => {
      if (!isSpeechTag(row.event)) return Effect.succeed([])
      const tag = row.event
      const decoded: Effect.Effect<Events.SpeechHistoryEntry, Schema.SchemaError> = tag === "UserSaid"
        ? Effect.map(decoders.UserSaid(row.payload), (payload) => ({ _tag: "UserSaid" as const, payload }))
        : tag === "HostReplied"
        ? Effect.map(decoders.HostReplied(row.payload), (payload) => ({ _tag: "HostReplied" as const, payload }))
        : Effect.map(decoders.AgentSpoke(row.payload), (payload) => ({ _tag: "AgentSpoke" as const, payload }))
      return decoded.pipe(
        Effect.map((entry) => [entry]),
        Effect.catch((e) => Effect.logWarning(`[history] skipped an undecodable ${tag} entry: ${e.message}`).pipe(Effect.as([])))
      )
    }

    return SpeechHistory.of({
      recent: Effect.fn("SpeechHistory.recent")(function*(limit?: number) {
        const n = clampHistoryLimit(limit)
        yield* Effect.annotateCurrentSpan({ limit: n })
        const rows = yield* sql<{ readonly event: string; readonly payload: Uint8Array }>`
          SELECT event, payload FROM effect_events
          WHERE store_id = ${storeId} AND ${sql.in("event", SPEECH_TAGS)}
          ORDER BY sequence DESC
          LIMIT ${n}
        `.pipe(Effect.mapError((e) => new GatewayUnavailable({ reason: `Speech history unavailable: ${e.message}` })))
        const entries = yield* Effect.forEach(rows.toReversed(), decodeRow)
        return entries.flat()
      })
    })
  })
)
