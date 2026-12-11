import { AgentId, NotSpokenAttachment } from "@swa/protocol"
import { Effect, Schema, SynchronizedRef } from "effect"
import { ClusterSchema, Entity } from "effect/cluster"
import { Rpc } from "effect/rpc"
import { SqlClient } from "effect/sql"

/**
 * A spoken reply or question an agent has for the user that nobody has heard yet. Its
 * `TurnDelivery` workflow (`executionId`) owns the wait; this record mirrors that workflow's
 * payload so the gateway can list and play it without asking the workflow engine.
 */
export class PendingDelivery extends Schema.Class<PendingDelivery>("swa/PendingDelivery")({
  agentId: AgentId,
  /** `run:<runId>` for a settled run, `input:<requestId>` for a question or approval. */
  turnId: Schema.String,
  kind: Schema.Literals(["run_settled", "needs_input"]),
  executionId: Schema.String,
  /** Sanitized 1-3 sentence text, exactly what `HearWaiting` speaks. */
  spokenText: Schema.String,
  canExpandMore: Schema.Boolean,
  attachments: Schema.Array(NotSpokenAttachment),
  offeredAtMs: Schema.Number
}) {}

/** How many delivered turn ids each thread remembers, so replayed T3 events are not re-announced. */
export const DELIVERED_HISTORY = 64

export class AgentThreadState extends Schema.Class<AgentThreadState>("swa/AgentThreadState")({
  /** The newest turn still waiting to be heard (a newer turn supersedes an older one). */
  pending: Schema.NullOr(PendingDelivery),
  /**
   * Turns that were spoken, heard, superseded, withdrawn or expired, newest first. A turn in
   * this list is never offered again. (T3 run ids are not ordered, so this replaces the earlier
   * numeric `lastSpokenPosition`, which nothing could fill reliably.)
   */
  delivered: Schema.Array(Schema.String)
}) {}

const emptyState = new AgentThreadState({ pending: null, delivered: [] })

export const DeliveryOutcome = Schema.Literals(["heard", "timeout", "superseded", "spoken", "withdrawn"])
export type DeliveryOutcome = typeof DeliveryOutcome.Type

export const GetThreadState = Rpc.make("GetThreadState", {
  success: AgentThreadState
})

/** Registers a pending delivery. Rejected when the turn was already delivered. */
export const OfferTurn = Rpc.make("OfferTurn", {
  payload: { delivery: PendingDelivery },
  success: Schema.Struct({
    accepted: Schema.Boolean,
    /** The older pending delivery this one replaced; its workflow must be told. */
    superseded: Schema.NullOr(PendingDelivery)
  })
}).annotate(ClusterSchema.Persisted, true)

/**
 * Marks a turn delivered. `spoken` (the turn was just spoken to the user) also clears an older
 * pending turn; every other outcome clears the pending delivery only if it is this turn.
 */
export const ResolveTurn = Rpc.make("ResolveTurn", {
  payload: { turnId: Schema.String, outcome: DeliveryOutcome },
  success: Schema.Struct({ cleared: Schema.NullOr(PendingDelivery) })
}).annotate(ClusterSchema.Persisted, true)

export const AgentThread = Entity.make("AgentThread", [GetThreadState, OfferTurn, ResolveTurn])

const remember = (delivered: ReadonlyArray<string>, ...turnIds: ReadonlyArray<string>) =>
  [...turnIds, ...delivered.filter((id) => !turnIds.includes(id))].slice(0, DELIVERED_HISTORY)

/** Pure state transitions (exported for tests). */
export const offerTurn = (state: AgentThreadState, delivery: PendingDelivery) => {
  if (state.delivered.includes(delivery.turnId)) {
    return { result: { accepted: false, superseded: null }, next: state }
  }
  if (state.pending?.turnId === delivery.turnId) {
    return { result: { accepted: true, superseded: null }, next: state }
  }
  const superseded = state.pending
  return {
    result: { accepted: true, superseded },
    next: new AgentThreadState({
      pending: delivery,
      delivered: superseded ? remember(state.delivered, superseded.turnId) : state.delivered
    })
  }
}

export const resolveTurn = (state: AgentThreadState, turnId: string, outcome: DeliveryOutcome) => {
  const pending = state.pending
  const clears = pending !== null && (pending.turnId === turnId || outcome === "spoken")
  const cleared = clears ? pending : null
  return {
    result: { cleared },
    next: new AgentThreadState({
      pending: clears ? null : pending,
      delivered: cleared && cleared.turnId !== turnId
        ? remember(state.delivered, turnId, cleared.turnId)
        : remember(state.delivered, turnId)
    })
  }
}

const StateJson = Schema.fromJsonString(AgentThreadState)
const decodeState = Schema.decodeUnknownEffect(StateJson)
const encodeState = Schema.encodeEffect(StateJson)

/**
 * One entity per T3 thread. Its state lives in `swa_agent_thread` (a JSON column), written
 * before the in-memory copy changes; mutations are persisted cluster messages, so a mutation
 * sent just before a crash is redelivered on restart. The entity processes one message at a
 * time, so the read-modify-write below cannot interleave.
 */
export const AgentThreadLive = AgentThread.toLayer(
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const { entityId } = yield* Entity.CurrentAddress

    yield* sql`CREATE TABLE IF NOT EXISTS swa_agent_thread (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL
    )`

    const rows = yield* sql<{ readonly state: string }>`SELECT state FROM swa_agent_thread WHERE id = ${entityId}`
    const initial = rows[0] ? yield* decodeState(rows[0].state) : emptyState
    const stateRef = yield* SynchronizedRef.make(initial)

    const save = (next: AgentThreadState) =>
      encodeState(next).pipe(
        Effect.flatMap((json) =>
          sql`INSERT INTO swa_agent_thread (id, state) VALUES (${entityId}, ${json})
              ON CONFLICT(id) DO UPDATE SET state = excluded.state`
        )
      )

    const transition = <A>(f: (state: AgentThreadState) => { readonly result: A; readonly next: AgentThreadState }) =>
      SynchronizedRef.modifyEffect(stateRef, (state) => {
        const { next, result } = f(state)
        return next === state ? Effect.succeed([result, state] as const) : save(next).pipe(Effect.as([result, next] as const))
      }).pipe(Effect.orDie)

    return AgentThread.of({
      GetThreadState: () => SynchronizedRef.get(stateRef),
      OfferTurn: ({ payload }) => transition((s) => offerTurn(s, payload.delivery)),
      ResolveTurn: ({ payload }) => transition((s) => resolveTurn(s, payload.turnId, payload.outcome))
    })
  }).pipe(Effect.orDie),
  { maxIdleTime: "5 minutes" }
)
