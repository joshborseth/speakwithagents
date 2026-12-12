import { Agent, type Environment, type Persona } from "@swa/protocol"
import type { T3ThreadSummary } from "../t3/T3Client.ts"
import type { AgentBrief } from "./AgentBriefs.ts"

export const toAgentView = (
  summary: T3ThreadSummary,
  env: Environment,
  persona: Persona,
  brief?: AgentBrief
): Agent =>
  new Agent({
    id: summary.threadId,
    projectId: summary.projectId,
    projectName: summary.projectName,
    title: summary.title,
    environment: env,
    persona,
    status: summary.status,
    pending: summary.pending,
    hasMoreDetail: summary.status === "waiting" || summary.status === "done",
    updatedAtMs: summary.updatedAtMs,
    ...(brief?.activity ? { activity: brief.activity } : {}),
    ...(brief?.task ? { task: brief.task } : {})
  })

/** Settled threads stay listed this long after their last activity. */
export const RECENT_SETTLED_MS = 3 * 60 * 60 * 1000

/**
 * Which T3 threads the app sees as agents: top-level, non-archived threads outside the Host
 * project that are still open (not settled), waiting on the user, or active in the last three
 * hours. `include` forces specific threads in (the focused agent, a thread awaiting a spoken
 * reply). The result is capped at `max` (the persona pool size) so every name is unique.
 */
export const selectAgentThreads = (args: {
  readonly threads: ReadonlyArray<T3ThreadSummary>
  readonly include: ReadonlyArray<T3ThreadSummary>
  readonly isHost: (t: T3ThreadSummary) => boolean
  readonly nowMs: number
  readonly max: number
}): ReadonlyArray<T3ThreadSummary> => {
  const eligible = (t: T3ThreadSummary) => !t.archived && t.parentThreadId === null && !args.isHost(t)
  const forced = args.include.filter(eligible)
  const forcedIds = new Set(forced.map((t) => t.threadId))
  const listed = args.threads.filter(
    (t) =>
      eligible(t) &&
      !forcedIds.has(t.threadId) &&
      (!t.settled || t.pending !== null || args.nowMs - t.updatedAtMs < RECENT_SETTLED_MS)
  )
  return [...forced.slice(0, args.max), ...listed.slice(0, Math.max(0, args.max - forced.length))].sort(
    (a, b) => b.updatedAtMs - a.updatedAtMs
  )
}
