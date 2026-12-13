import type { Agent, Environment } from "@swa/protocol"
import type { AttentionByEnvironment } from "../services/GatewayClient.ts"

/** An agent waiting on the user: a pending approval or question. */
export const needsYou = (agent: Agent): boolean => agent.status === "waiting" || agent.pending !== null

/** Who the user is in conversation with, and until when (the conversation window). */
export interface ConversationWindow {
  /** The gateway that spoke last or handled the user's last utterance. */
  readonly owner: Environment | null
  readonly untilMs: number
}

/**
 * How each gateway should treat an utterance that starts now: a follow-up for the gateway
 * the user is talking with (inside its window, or over its speech: `speaking`), ambient for
 * every other gateway, and ambient everywhere outside a window.
 */
export const attentionAt = (
  window: ConversationWindow,
  speaking: Environment | null,
  nowMs: number
): AttentionByEnvironment => {
  const owner = speaking ?? (window.owner !== null && nowMs < window.untilMs ? window.owner : null)
  return {
    personal: owner === "personal" ? "followUp" : "ambient",
    work: owner === "work" ? "followUp" : "ambient"
  }
}
