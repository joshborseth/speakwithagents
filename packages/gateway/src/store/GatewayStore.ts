import { Context, Effect, Layer, Ref } from "effect"
import { SqlClient } from "effect/sql"

export interface PersonaAssignmentRow {
  readonly threadId: string
  readonly personaId: string
  readonly assignedAtMs: number
  readonly lastSeenAtMs: number
}

/**
 * Small durable state the gateway keeps for itself in its SQLite DB: a key/value table
 * (the Host project and thread ids) and the persona assignment per T3 thread.
 */
export class GatewayStore extends Context.Service<GatewayStore, {
  readonly getKv: (key: string) => Effect.Effect<string | undefined>
  readonly setKv: (key: string, value: string) => Effect.Effect<void>
  readonly loadPersonaAssignments: () => Effect.Effect<ReadonlyArray<PersonaAssignmentRow>>
  readonly savePersonaAssignments: (rows: ReadonlyArray<PersonaAssignmentRow>) => Effect.Effect<void>
  /** Forgets the persona rows of threads that lost their name. */
  readonly deletePersonaAssignments: (threadIds: ReadonlyArray<string>) => Effect.Effect<void>
}>()("swa/GatewayStore") {}

export const SqlGatewayStoreLive: Layer.Layer<GatewayStore, never, SqlClient.SqlClient> = Layer.effect(
  GatewayStore,
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE IF NOT EXISTS swa_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)`.pipe(Effect.orDie)
    yield* sql`CREATE TABLE IF NOT EXISTS swa_persona_assignment (
      thread_id TEXT PRIMARY KEY,
      persona_id TEXT NOT NULL,
      assigned_at_ms INTEGER NOT NULL,
      last_seen_at_ms INTEGER NOT NULL
    )`.pipe(Effect.orDie)

    return {
      getKv: (key) =>
        sql<{ value: string }>`SELECT value FROM swa_kv WHERE key = ${key}`.pipe(
          Effect.map((rows) => rows[0]?.value),
          Effect.orDie
        ),
      setKv: (key, value) =>
        sql`INSERT INTO swa_kv (key, value) VALUES (${key}, ${value})
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`.pipe(Effect.asVoid, Effect.orDie),
      loadPersonaAssignments: () =>
        sql<PersonaAssignmentRow>`SELECT thread_id AS threadId, persona_id AS personaId,
            assigned_at_ms AS assignedAtMs, last_seen_at_ms AS lastSeenAtMs
          FROM swa_persona_assignment`.pipe(Effect.orDie),
      savePersonaAssignments: (rows) =>
        rows.length === 0
          ? Effect.void
          : sql.withTransaction(
            Effect.forEach(
              rows,
              (r) =>
                sql`INSERT INTO swa_persona_assignment (thread_id, persona_id, assigned_at_ms, last_seen_at_ms)
                    VALUES (${r.threadId}, ${r.personaId}, ${r.assignedAtMs}, ${r.lastSeenAtMs})
                    ON CONFLICT(thread_id) DO UPDATE SET
                      persona_id = excluded.persona_id,
                      assigned_at_ms = excluded.assigned_at_ms,
                      last_seen_at_ms = excluded.last_seen_at_ms`,
              { discard: true }
            )
          ).pipe(Effect.orDie),
      deletePersonaAssignments: (threadIds) =>
        threadIds.length === 0
          ? Effect.void
          : sql.withTransaction(
            Effect.forEach(threadIds, (id) => sql`DELETE FROM swa_persona_assignment WHERE thread_id = ${id}`, {
              discard: true
            })
          ).pipe(Effect.orDie)
    }
  })
)

/** In-memory store for tests and `--demo`. */
export const MemoryGatewayStoreLive: Layer.Layer<GatewayStore> = Layer.effect(
  GatewayStore,
  Effect.gen(function*() {
    const kv = yield* Ref.make(new Map<string, string>())
    const personas = yield* Ref.make(new Map<string, PersonaAssignmentRow>())
    return {
      getKv: (key) => Ref.get(kv).pipe(Effect.map((m) => m.get(key))),
      setKv: (key, value) => Ref.update(kv, (m) => new Map(m).set(key, value)),
      loadPersonaAssignments: () => Ref.get(personas).pipe(Effect.map((m) => [...m.values()])),
      savePersonaAssignments: (rows) =>
        Ref.update(personas, (m) => {
          const next = new Map(m)
          for (const r of rows) next.set(r.threadId, r)
          return next
        }),
      deletePersonaAssignments: (threadIds) =>
        Ref.update(personas, (m) => {
          const next = new Map(m)
          for (const id of threadIds) next.delete(id)
          return next
        })
    }
  })
)
