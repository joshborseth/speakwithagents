import { personaForThreadId } from "@swa/protocol"
import { Effect, Ref, Schema } from "effect"
import { ClusterSchema, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"
import { SqlClient } from "effect/sql"

export class ThreadEntityState extends Schema.Class<ThreadEntityState>("swa/ThreadEntityState")({
  personaId: Schema.String,
  voice: Schema.String,
  lastSpokenPosition: Schema.Int
}) {}

export const GetThreadState = Rpc.make("GetThreadState", {
  success: ThreadEntityState
})

export const SetThreadPersona = Rpc.make("SetThreadPersona", {
  payload: { personaId: Schema.String, voice: Schema.String },
  success: ThreadEntityState
}).annotate(ClusterSchema.Persisted, true)

export const MarkTurnSpoken = Rpc.make("MarkTurnSpoken", {
  payload: { position: Schema.Int },
  success: ThreadEntityState
}).annotate(ClusterSchema.Persisted, true)

export const AgentThread = Entity.make("AgentThread", [
  GetThreadState,
  SetThreadPersona,
  MarkTurnSpoken
])

const decodeState = Schema.decodeUnknownEffect(ThreadEntityState)

export const AgentThreadLive = AgentThread.toLayer(
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const address = yield* Entity.CurrentAddress
    const id = address.entityId

    yield* sql`CREATE TABLE IF NOT EXISTS agent_thread_state (
      id TEXT PRIMARY KEY,
      persona_id TEXT NOT NULL,
      voice TEXT NOT NULL,
      last_spoken_position INTEGER NOT NULL
    )`

    const rows = yield* sql<{ personaId: string; voice: string; lastSpokenPosition: number }>`
      SELECT persona_id AS personaId, voice, last_spoken_position AS lastSpokenPosition
      FROM agent_thread_state WHERE id = ${id}
    `
    const defaultPersona = personaForThreadId(id)
    const initial = rows[0]
      ? yield* decodeState(rows[0])
      : new ThreadEntityState({
          personaId: defaultPersona.id,
          voice: defaultPersona.kokoroVoice,
          lastSpokenPosition: 0
        })

    const stateRef = yield* Ref.make(initial)

    const save = (next: ThreadEntityState) =>
      sql`INSERT INTO agent_thread_state (id, persona_id, voice, last_spoken_position)
          VALUES (${id}, ${next.personaId}, ${next.voice}, ${next.lastSpokenPosition})
          ON CONFLICT(id) DO UPDATE SET
            persona_id = excluded.persona_id,
            voice = excluded.voice,
            last_spoken_position = excluded.last_spoken_position`.pipe(
        Effect.andThen(Ref.set(stateRef, next)),
        Effect.as(next),
        Effect.orDie
      )

    return AgentThread.of({
      GetThreadState: () => Ref.get(stateRef),
      SetThreadPersona: ({ payload }) =>
        Ref.get(stateRef).pipe(
          Effect.flatMap((s) =>
            save(
              new ThreadEntityState({
                personaId: payload.personaId,
                voice: payload.voice,
                lastSpokenPosition: s.lastSpokenPosition
              })
            )
          )
        ),
      MarkTurnSpoken: ({ payload }) =>
        Ref.get(stateRef).pipe(
          Effect.flatMap((s) =>
            save(
              new ThreadEntityState({
                ...s,
                lastSpokenPosition: payload.position
              })
            )
          )
        )
    })
  }).pipe(Effect.orDie),
  { maxIdleTime: "5 minutes" }
)
