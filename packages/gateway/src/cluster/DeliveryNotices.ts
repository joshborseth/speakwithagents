import { type AgentId } from "@swa/protocol"
import { Context, Effect, Layer, PubSub, Stream } from "effect"

/** A pending delivery that ended without the gateway speaking it right then. */
export interface DeliveryNotice {
  readonly agentId: AgentId
  readonly turnId: string
  /** "timeout": nobody asked in time. "heard": a client asked to hear it (maybe another device). */
  readonly outcome: "heard" | "timeout"
}

/**
 * In-process notices from the `TurnDelivery` workflow to the hub, so every connected app drops
 * an agent's "unheard" banner when its delivery times out or is heard on another device. (The
 * hub itself already announces turns it speaks, withdraws or supersedes.)
 */
export class DeliveryNotices extends Context.Service<DeliveryNotices, {
  readonly publish: (notice: DeliveryNotice) => Effect.Effect<void>
  readonly notices: Stream.Stream<DeliveryNotice>
}>()("swa/DeliveryNotices") {}

export const DeliveryNoticesLive = Layer.effect(
  DeliveryNotices,
  Effect.gen(function*() {
    const pubsub = yield* PubSub.unbounded<DeliveryNotice>()
    return DeliveryNotices.of({
      publish: (notice) => Effect.asVoid(PubSub.publish(pubsub, notice)),
      notices: Stream.fromPubSub(pubsub)
    })
  })
)
