import { AgentId, NotSpokenAttachment } from "@swa/protocol"
import { Effect, Schema } from "effect"
import { Activity, DurableClock, DurableDeferred, Workflow } from "effect/workflow"
import { AgentThread } from "./AgentThread.ts"
import { DeliveryNotices } from "./DeliveryNotices.ts"

export const TurnDeliveryPayload = {
  agentId: AgentId,
  turnId: Schema.String,
  kind: Schema.Literals(["run_settled", "needs_input"]),
  spokenText: Schema.String,
  canExpandMore: Schema.Boolean,
  attachments: Schema.Array(NotSpokenAttachment),
  offeredAtMs: Schema.Number
}

export const TurnDeliveryOutcome = Schema.Literals(["heard", "superseded", "timeout"])
export type TurnDeliveryOutcome = typeof TurnDeliveryOutcome.Type

/**
 * One execution per agent turn the user has not heard yet (idempotent per agent and turn, so a
 * replayed T3 event attaches to the existing execution instead of starting another). It holds
 * the spoken text in its payload, waits durably (across gateway restarts) until the user asks
 * to hear it, a newer turn supersedes it, or the hear timeout passes, and then marks the turn
 * delivered on the agent's `AgentThread` entity.
 */
export const TurnDelivery = Workflow.make("TurnDelivery", {
  payload: TurnDeliveryPayload,
  success: Schema.Struct({ outcome: TurnDeliveryOutcome }),
  idempotencyKey: ({ agentId, turnId }) => `${agentId}/${turnId}`
})

/**
 * Completed from outside the workflow: "heard" when the user taps the banner or asks to hear
 * the agent, "superseded" when a newer turn of the same agent replaces this one.
 */
export const UserAskedToHear = DurableDeferred.make("UserAskedToHear", {
  success: Schema.Literals(["heard", "superseded"])
})

/** Completes the `UserAskedToHear` deferred of one execution. */
export const completeDelivery = (executionId: string, outcome: "heard" | "superseded") =>
  DurableDeferred.succeed(UserAskedToHear, {
    token: DurableDeferred.tokenFromExecutionId(UserAskedToHear, { workflow: TurnDelivery, executionId }),
    value: outcome
  })

export const TurnDeliveryLive = (hearTimeoutSeconds: number) =>
  TurnDelivery.toLayer(
    Effect.fn("TurnDelivery")(function*(payload, executionId) {
      yield* Effect.annotateCurrentSpan({ agentId: payload.agentId, turnId: payload.turnId, executionId })
      const outcome = yield* DurableDeferred.raceAll({
        name: "hear-or-timeout",
        success: TurnDeliveryOutcome,
        error: Schema.Never,
        effects: [
          DurableDeferred.await(UserAskedToHear),
          DurableClock.sleep({
            name: "hear-timeout",
            duration: `${hearTimeoutSeconds} seconds`,
            inMemoryThreshold: 0
          }).pipe(Effect.as("timeout" as const))
        ]
      })

      yield* Activity.make({
        name: "resolve",
        execute: Effect.gen(function*() {
          const thread = (yield* AgentThread.client)(payload.agentId)
          const { cleared } = yield* thread.ResolveTurn({ turnId: payload.turnId, outcome })
          // This turn was still the pending one and just stopped being unheard: tell the hub,
          // so connected apps drop its banner. (Superseded turns are announced by their successor.)
          if (cleared?.turnId === payload.turnId && outcome !== "superseded") {
            yield* (yield* DeliveryNotices).publish({ agentId: payload.agentId, turnId: payload.turnId, outcome })
          }
        }).pipe(Effect.orDie)
      })

      yield* Effect.logDebug(`[delivery] ${payload.agentId} ${payload.turnId}: ${outcome}`)
      return { outcome }
    })
  )
