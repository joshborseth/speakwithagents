import type { Agent } from "@swa/protocol"

/**
 * An agent the user should hear from: a pending question or approval, or a
 * reply the gateway holds unheard (`unheardSummary`). These get the chime,
 * the banner and the "waiting" count.
 */
export const needsYou = (agent: Agent): boolean => agent.status === "waiting" || agent.unheardSummary !== undefined
