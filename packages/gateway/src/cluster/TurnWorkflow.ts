import { Effect, Schema } from "effect"
import { Activity, DurableClock, DurableDeferred, Workflow } from "effect/workflow"
import { sanitizeForSpeech } from "../t3/HostRouter.ts"
import { AgentThread } from "./AgentThread.ts"

export const TurnDelivery = Workflow.make("TurnDelivery", {
  payload: {
    agentId: Schema.String,
    turnId: Schema.String,
    rawText: Schema.String,
    position: Schema.Int
  },
  success: Schema.Struct({
    outcome: Schema.Literals(["heard", "timeout"]),
    shortSpoken: Schema.String
  }),
  idempotencyKey: ({ turnId }) => turnId
})

/** Completed externally when the user taps a waiting banner or asks to hear the agent. */
export const UserAskedToHear = DurableDeferred.make("UserAskedToHear")

export const TurnDeliveryLive = (hearTimeoutSeconds: number) =>
  TurnDelivery.toLayer(
    Effect.fn(function*(payload, executionId) {
      yield* Effect.logInfo(
        `[workflow ${executionId.slice(0, 8)}] TurnDelivery started for ${payload.agentId}/${payload.turnId}`
      )

      const shortSpoken = yield* Activity.make({
        name: "sanitizeForSpeech",
        success: Schema.String,
        execute: Effect.sync(() => sanitizeForSpeech(payload.rawText).shortSpoken)
      })

      const outcome = yield* DurableDeferred.raceAll({
        name: "await-user-hear-or-timeout",
        success: Schema.Literals(["heard", "timeout"]),
        error: Schema.Never,
        effects: [
          DurableDeferred.await(UserAskedToHear).pipe(Effect.as("heard" as const)),
          DurableClock.sleep({
            name: "hear-timeout",
            duration: `${hearTimeoutSeconds} seconds`,
            inMemoryThreshold: 0
          }).pipe(Effect.as("timeout" as const))
        ]
      })

      yield* Activity.make({
        name: "markDelivered",
        execute: Effect.gen(function*() {
          const client = yield* AgentThread.client
          yield* client(payload.agentId)
            .MarkTurnSpoken({ position: payload.position })
            .pipe(Effect.orDie)
        })
      })

      return { outcome, shortSpoken }
    })
  )
