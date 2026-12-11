import { type Duration, Effect, Layer, Schedule } from "effect"
import { SqlClient } from "effect/sql"
import { storeId } from "./EventLogServerLayer.ts"
import { MAX_HISTORY_LIMIT } from "./SpeechHistory.ts"

/** How many speech-log entries (`effect_events` rows of the gateway's store) are kept. */
export const SPEECH_LOG_MAX_ENTRIES = 5_000

const SPEECH_TAGS = ["UserSaid", "HostReplied", "AgentSpoke"] as const

/**
 * Deletes the oldest speech-log rows so the store keeps at most `keepEntries` of them, but never
 * one of the newest `keepSpeech` spoken lines, so `ListSpeechHistory` (at most
 * `MAX_HISTORY_LIMIT` lines) always returns the same answer it would without pruning.
 *
 * Sync stays correct: the store's next sequence lives in `effect_events_stores`, so new entries
 * keep counting up, and clients read "everything after my cursor"; a client whose cursor is
 * older than the oldest kept row simply receives the kept rows. Only the gateway writes this
 * store (clients are read-only), with fresh entry ids, so a deleted entry id is never re-sent.
 * Returns how many rows were deleted.
 */
export const pruneSpeechLog = (options: {
  readonly keepEntries?: number
  readonly keepSpeech?: number
} = {}) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const keepEntries = Math.max(1, options.keepEntries ?? SPEECH_LOG_MAX_ENTRIES)
    const keepSpeech = Math.max(1, options.keepSpeech ?? MAX_HISTORY_LIMIT)
    const nth = yield* sql<{ readonly sequence: number }>`
      SELECT sequence FROM effect_events WHERE store_id = ${storeId}
      ORDER BY sequence DESC LIMIT 1 OFFSET ${keepEntries - 1}`
    if (nth.length === 0) return 0
    const speech = yield* sql<{ readonly sequence: number }>`
      SELECT sequence FROM effect_events
      WHERE store_id = ${storeId} AND ${sql.in("event", SPEECH_TAGS)}
      ORDER BY sequence DESC LIMIT 1 OFFSET ${keepSpeech - 1}`
    // Fewer spoken lines than `keepSpeech`: keep all of them (from the oldest one on).
    const oldestSpeech = speech[0] ? [] : yield* sql<{ readonly sequence: number | null }>`
      SELECT MIN(sequence) AS sequence FROM effect_events
      WHERE store_id = ${storeId} AND ${sql.in("event", SPEECH_TAGS)}`
    const speechBoundary = speech[0]
      ? Number(speech[0].sequence)
      : oldestSpeech[0]?.sequence == null
      ? Number.POSITIVE_INFINITY
      : Number(oldestSpeech[0].sequence)
    // Keep from whichever boundary is older, so both limits hold.
    const cutoff = Math.min(Number(nth[0]!.sequence), speechBoundary)
    if (cutoff <= 0) return 0
    const before = yield* sql<{ readonly n: number }>`
      SELECT COUNT(*) AS n FROM effect_events WHERE store_id = ${storeId} AND sequence < ${cutoff}`
    const n = Number(before[0]?.n ?? 0)
    if (n > 0) yield* sql`DELETE FROM effect_events WHERE store_id = ${storeId} AND sequence < ${cutoff}`
    return n
  })

/**
 * Prunes the speech log shortly after start and then every `interval` (default 1 hour).
 * A failed prune (for example the table not created yet) is logged and retried next time.
 */
export const SpeechLogRetentionLive = (options: {
  readonly keepEntries?: number
  readonly keepSpeech?: number
  readonly interval?: Duration.Input
  readonly initialDelay?: Duration.Input
} = {}): Layer.Layer<never, never, SqlClient.SqlClient> =>
  Layer.effectDiscard(
    Effect.gen(function*() {
      const prune = pruneSpeechLog(options).pipe(
        Effect.tap((n) => n > 0 ? Effect.logInfo(`[eventlog] pruned ${n} old speech-log entries`) : Effect.void),
        Effect.catchCause((cause) => Effect.logWarning("[eventlog] speech-log prune failed", cause))
      )
      yield* Effect.sleep(options.initialDelay ?? "1 minute").pipe(
        Effect.andThen(prune.pipe(Effect.repeat(Schedule.spaced(options.interval ?? "1 hour")))),
        Effect.forkScoped
      )
    })
  )
