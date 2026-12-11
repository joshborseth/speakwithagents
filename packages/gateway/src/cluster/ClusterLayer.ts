import { Layer } from "effect"
import { ClusterWorkflowEngine, SingleRunner } from "effect/cluster"
import { Digest } from "effect/crypto"
import { AgentThreadLive } from "./AgentThread.ts"
import { DeliveryNoticesLive } from "./DeliveryNotices.ts"
import { TurnDeliveriesLive } from "./TurnDeliveries.ts"
import { TurnDeliveryLive } from "./TurnWorkflow.ts"

/**
 * One in-process cluster runner whose messages, workflow state and shard locks live in the
 * gateway's SQLite database (the `SqlClient` in the environment), so suspended `TurnDelivery`
 * workflows and persisted entity messages survive a restart. The shard locks are keyed by the
 * runner address, so a restarted gateway reclaims them at once.
 */
export const WorkflowEngineLive = ClusterWorkflowEngine.layer.pipe(
  Layer.provideMerge(SingleRunner.layer({ runnerStorage: "sql" })),
  Layer.provide(Digest.layerWebCrypto)
)

/**
 * Durable deliveries: the `AgentThread` entity, the `TurnDelivery` workflow and the
 * `TurnDeliveries` service the hub calls, plus the `DeliveryNotices` the workflow sends the hub.
 * Requires the gateway's `SqlClient`.
 */
export const DeliveriesLive = (hearTimeoutSeconds: number) =>
  TurnDeliveriesLive.pipe(
    Layer.provideMerge(Layer.mergeAll(AgentThreadLive, TurnDeliveryLive(hearTimeoutSeconds))),
    Layer.provide(WorkflowEngineLive),
    Layer.provideMerge(DeliveryNoticesLive)
  )
