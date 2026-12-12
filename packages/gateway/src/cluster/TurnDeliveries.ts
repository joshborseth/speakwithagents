import { type AgentId, NotSpokenAttachment } from "@swa/protocol"
import { Context, Effect, Layer, Schema } from "effect"
import { type Sharding } from "effect/cluster"
import { type WorkflowEngine } from "effect/workflow"
import { AgentThread, type DeliveryOutcome, PendingDelivery } from "./AgentThread.ts"
import { completeDelivery, TurnDelivery } from "./TurnWorkflow.ts"

export class DeliveryError extends Schema.TaggedError<DeliveryError>()("DeliveryError", {
  agentId: Schema.String,
  operation: Schema.String,
  reason: Schema.String
}) {}

export interface TurnOffer {
  readonly agentId: AgentId
  readonly turnId: string
  readonly kind: "run_settled" | "needs_input"
  readonly spokenText: string
  readonly canExpandMore: boolean
  readonly attachments: ReadonlyArray<NotSpokenAttachment>
  readonly offeredAtMs: number
}

/**
 * What the hub uses to keep "unheard" agent turns durable: the `AgentThread` entity holds the
 * per-thread index (pending turn + recently delivered turn ids) and a `TurnDelivery` workflow
 * owns each pending turn's wait.
 */
export class TurnDeliveries extends Context.Service<TurnDeliveries, {
  /**
   * Makes a turn nobody heard a pending delivery: starts its workflow and registers it on the
   * thread (superseding an older pending turn). "duplicate" when the turn was already
   * delivered or is already pending, e.g. a T3 event replayed after a restart.
   */
  readonly offer: (turn: TurnOffer) => Effect.Effect<"offered" | "duplicate", DeliveryError>
  /** Was this turn already spoken, heard or offered? */
  readonly isKnown: (agentId: AgentId, turnId: string) => Effect.Effect<boolean, DeliveryError>
  /**
   * The turn was spoken to the user right away (they spoke to that agent, or the agent spoke up on its own):
   * never offer it, and drop any older pending turn of that agent.
   */
  readonly recordSpoken: (agentId: AgentId, turnId: string) => Effect.Effect<void, DeliveryError>
  /** The turn stopped mattering (a question answered elsewhere): stop offering it. */
  readonly withdraw: (agentId: AgentId, turnId: string) => Effect.Effect<void, DeliveryError>
  readonly pending: (agentId: AgentId) => Effect.Effect<PendingDelivery | null, DeliveryError>
  /** The user asked to hear it: completes the workflow, which marks it delivered. */
  readonly markHeard: (delivery: PendingDelivery) => Effect.Effect<void>
}>()("swa/TurnDeliveries") {}

export const TurnDeliveriesLive: Layer.Layer<TurnDeliveries, never, Sharding.Sharding | WorkflowEngine.WorkflowEngine> =
  Layer.effect(
    TurnDeliveries,
    Effect.gen(function*() {
      const threads = yield* AgentThread.client
      const engine = yield* Effect.context<WorkflowEngine.WorkflowEngine>()

      const fail = (agentId: string, operation: string) => (e: { readonly _tag: string; readonly message?: string }) =>
        new DeliveryError({ agentId, operation, reason: e.message || e._tag })

      const stateOf = (agentId: AgentId) =>
        threads(agentId).GetThreadState().pipe(Effect.mapError(fail(agentId, "GetThreadState")))

      const resolve = Effect.fn("TurnDeliveries.resolve")(function*(
        agentId: AgentId,
        turnId: string,
        outcome: DeliveryOutcome
      ) {
        yield* Effect.annotateCurrentSpan({ agentId, turnId, outcome })
        const { cleared } = yield* threads(agentId).ResolveTurn({ turnId, outcome }).pipe(
          Effect.mapError(fail(agentId, "ResolveTurn"))
        )
        // End the cleared turn's workflow; it then records the same outcome (a no-op now).
        if (cleared) {
          yield* completeDelivery(cleared.executionId, cleared.turnId === turnId ? "heard" : "superseded").pipe(
            Effect.provide(engine)
          )
        }
      })

      return TurnDeliveries.of({
        offer: Effect.fn("TurnDeliveries.offer")(function*(turn) {
          yield* Effect.annotateCurrentSpan({ agentId: turn.agentId, turnId: turn.turnId, kind: turn.kind })
          const state = yield* stateOf(turn.agentId)
          if (state.delivered.includes(turn.turnId) || state.pending?.turnId === turn.turnId) return "duplicate"
          const payload = {
            agentId: turn.agentId,
            turnId: turn.turnId,
            kind: turn.kind,
            spokenText: turn.spokenText,
            canExpandMore: turn.canExpandMore,
            attachments: turn.attachments,
            offeredAtMs: turn.offeredAtMs
          }
          // Start the workflow first: if the gateway dies before the offer below, the
          // workflow simply times out, rather than a pending turn existing with no workflow.
          const executionId = yield* TurnDelivery.execute(payload, { discard: true }).pipe(Effect.provide(engine))
          const { accepted, superseded } = yield* threads(turn.agentId)
            .OfferTurn({ delivery: new PendingDelivery({ ...payload, executionId }) })
            .pipe(Effect.mapError(fail(turn.agentId, "OfferTurn")))
          if (superseded) yield* completeDelivery(superseded.executionId, "superseded").pipe(Effect.provide(engine))
          return accepted ? "offered" : "duplicate"
        }),
        isKnown: (agentId, turnId) =>
          stateOf(agentId).pipe(
            Effect.map((s) => s.delivered.includes(turnId) || s.pending?.turnId === turnId)
          ),
        recordSpoken: (agentId, turnId) => resolve(agentId, turnId, "spoken"),
        withdraw: (agentId, turnId) => resolve(agentId, turnId, "withdrawn"),
        pending: (agentId) => stateOf(agentId).pipe(Effect.map((s) => s.pending)),
        markHeard: (delivery) => completeDelivery(delivery.executionId, "heard").pipe(Effect.provide(engine))
      })
    })
  )
