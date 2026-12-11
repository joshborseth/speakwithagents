import { type Duration, Layer } from "effect"
import { ClusterWorkflowEngine, MessageRetention, SingleRunner } from "effect/cluster"
import { Digest } from "effect/crypto"
import { AgentThread, AgentThreadLive } from "./AgentThread.ts"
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
 * How long a finished `AgentThread` request (and its reply) stays in cluster message storage.
 * Every offer and resolve is a persisted message, so without a retention the table grows by a
 * few rows per spoken turn forever. A day is far longer than any redelivery window; the
 * requests carry no primary key, so nothing reads them back after they complete. The
 * `TurnDelivery` workflow entity is deliberately not covered: workflows rely on stored replies.
 */
export const AGENT_THREAD_MESSAGE_RETENTION: Duration.Input = "1 day"

/**
 * Durable deliveries: the `AgentThread` entity, the `TurnDelivery` workflow and the
 * `TurnDeliveries` service the hub calls, plus the `DeliveryNotices` the workflow sends the hub.
 * Requires the gateway's `SqlClient`.
 */
export const DeliveriesLive = (
  hearTimeoutSeconds: number,
  retention: { readonly retention?: Duration.Input; readonly interval?: Duration.Input } = {}
) =>
  TurnDeliveriesLive.pipe(
    Layer.provideMerge(Layer.mergeAll(
      AgentThreadLive,
      TurnDeliveryLive(hearTimeoutSeconds),
      MessageRetention.make({
        entity: AgentThread,
        retention: retention.retention ?? AGENT_THREAD_MESSAGE_RETENTION,
        interval: retention.interval
      })
    )),
    Layer.provide(WorkflowEngineLive),
    Layer.provideMerge(DeliveryNoticesLive)
  )
