import { ALL_AGENT_PERSONAS, type Environment, type Persona, personasFor } from "@swa/protocol"
import { Clock, Context, Effect, Layer, Option, Semaphore } from "effect"
import { GatewayConfig } from "../config/GatewayConfig.ts"
import { GatewayStore, type PersonaAssignmentRow } from "../store/GatewayStore.ts"

/** A name is never taken from a thread seen this recently, even if it is not listed right now. */
export const PERSONA_PROTECT_MS = 30 * 60 * 1000

/**
 * Pure persona assignment for one listing.
 *
 * - `threadIds` is the listing, in priority order (most relevant first). It must not be longer
 *   than `pool`; callers cap the listing at the pool size.
 * - A name stays with whoever is currently shown under it: when two stored rows hold the same
 *   persona, the most recently seen holder keeps it, and the other thread gets a fresh name.
 * - A new name prefers a persona nobody holds, then one whose holder was seen least recently,
 *   but never one whose holder was seen in the last `protectMs` (unless nothing else is left),
 *   and never one already used in this listing. A thread that loses its name to another has its
 *   row deleted, so it gets a fresh name when it returns.
 *
 * Returns the persona per thread, the rows to persist (new, changed, or seen again), the threads
 * whose rows to delete, and the listed threads whose name changed.
 */
export const assignPersonas = (args: {
  readonly threadIds: ReadonlyArray<string>
  readonly existing: ReadonlyArray<PersonaAssignmentRow>
  readonly pool: ReadonlyArray<Persona>
  readonly nowMs: number
  readonly preferred?: (threadId: string) => string | undefined
  readonly protectMs?: number
}): {
  readonly personas: ReadonlyMap<string, Persona>
  readonly rows: ReadonlyArray<PersonaAssignmentRow>
  readonly deleted: ReadonlyArray<string>
  readonly renamed: ReadonlyArray<string>
} => {
  const { threadIds, existing, pool, nowMs } = args
  const protectMs = args.protectMs ?? PERSONA_PROTECT_MS
  const poolById = new Map(pool.map((p) => [p.id, p]))
  const byThread = new Map(existing.filter((r) => poolById.has(r.personaId)).map((r) => [r.threadId, r]))
  // A thread stored under a persona outside the pool (the other environment's) is renamed.
  const storedOutside = new Set(existing.filter((r) => !poolById.has(r.personaId)).map((r) => r.threadId))
  const ids = [...new Set(threadIds)].slice(0, pool.length)

  // The holder of each persona: the most recently seen row (then the most recent assignment).
  const holder = new Map<string, PersonaAssignmentRow>()
  for (const r of byThread.values()) {
    const h = holder.get(r.personaId)
    if (!h || r.lastSeenAtMs > h.lastSeenAtMs || (r.lastSeenAtMs === h.lastSeenAtMs && r.assignedAtMs > h.assignedAtMs)) {
      holder.set(r.personaId, r)
    }
  }

  const claimed = new Map<string, string>() // personaId -> threadId (this listing)
  const result = new Map<string, Persona>()
  const rows: Array<PersonaAssignmentRow> = []
  const deleted = new Set<string>()
  const renamed: Array<string> = []

  // 1. Listed threads that hold their stored persona keep it.
  for (const id of ids) {
    const r = byThread.get(id)
    if (!r || holder.get(r.personaId)?.threadId !== id) continue
    claimed.set(r.personaId, id)
    result.set(id, poolById.get(r.personaId)!)
    rows.push({ ...r, lastSeenAtMs: nowMs })
  }

  // 2. Everyone else gets a fresh name.
  const takeable = (p: Persona, allowRecent: boolean) => {
    if (claimed.has(p.id)) return false
    const h = holder.get(p.id)
    if (!h || deleted.has(h.threadId)) return true
    if (ids.includes(h.threadId) && result.has(h.threadId)) return false
    return allowRecent || nowMs - h.lastSeenAtMs >= protectMs
  }
  for (const id of ids) {
    if (result.has(id)) continue
    const preferredId = args.preferred?.(id)
    const choose = (allowRecent: boolean) => {
      const free = pool.filter((p) => takeable(p, allowRecent))
      return (preferredId ? free.find((p) => p.id === preferredId && !holder.has(p.id)) : undefined) ??
        free.find((p) => !holder.has(p.id) || deleted.has(holder.get(p.id)!.threadId)) ??
        [...free].sort((a, b) => (holder.get(a.id)?.lastSeenAtMs ?? 0) - (holder.get(b.id)?.lastSeenAtMs ?? 0))[0]
    }
    const pick = choose(false) ?? choose(true)
    if (!pick) break
    const previousHolder = holder.get(pick.id)
    if (previousHolder && previousHolder.threadId !== id) deleted.add(previousHolder.threadId)
    if ((byThread.has(id) && byThread.get(id)!.personaId !== pick.id) || storedOutside.has(id)) renamed.push(id)
    claimed.set(pick.id, id)
    result.set(id, pick)
    deleted.delete(id)
    rows.push({ threadId: id, personaId: pick.id, assignedAtMs: nowMs, lastSeenAtMs: nowMs })
  }
  // A listed thread's own row is replaced (upsert), not deleted.
  for (const id of ids) deleted.delete(id)
  return { personas: result, rows, deleted: [...deleted], renamed }
}

/** Demo threads are named after their persona ("thread-george"); keep that mapping. */
const demoPreference = (threadId: string): string | undefined => {
  const lower = threadId.toLowerCase()
  return ALL_AGENT_PERSONAS.find((p) => lower === `thread-${p.id}`)?.id
}

/**
 * The pool a registry names agents from: its environment's (`personasFor`) when the gateway's
 * config is present, else every persona (tests that build a router without a config).
 */
export const personaPool = (environment: Environment | undefined): ReadonlyArray<Persona> =>
  environment ? personasFor(environment) : ALL_AGENT_PERSONAS

export class PersonaRegistry extends Context.Service<PersonaRegistry, {
  readonly poolSize: number
  /** Personas for one listing: unique within it and stable across restarts. */
  readonly assign: (threadIds: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, Persona>>
  /** Like `assign`, and also which listed threads changed name (the app must be told). */
  readonly assignReporting: (
    threadIds: ReadonlyArray<string>
  ) => Effect.Effect<{ readonly personas: ReadonlyMap<string, Persona>; readonly renamed: ReadonlyArray<string> }>
}>()("swa/PersonaRegistry") {}

/**
 * Names are stored per thread and kept across restarts. The pool is the gateway's environment's
 * (read from `GatewayConfig` when it is provided); a stored name from the other pool is replaced
 * and reported as a rename.
 */
export const PersonaRegistryLive: Layer.Layer<PersonaRegistry, never, GatewayStore> = Layer.effect(
  PersonaRegistry,
  Effect.gen(function*() {
    const store = yield* GatewayStore
    const config = yield* Effect.serviceOption(GatewayConfig)
    const pool = personaPool(Option.getOrUndefined(Option.map(config, (c) => c.environment)))
    const lock = yield* Semaphore.make(1)
    const assignReporting = (threadIds: ReadonlyArray<string>) =>
      lock.withPermits(1)(
        Effect.gen(function*() {
          // Load, assign and save under one lock, so concurrent listings never hand out the
          // same persona twice or overwrite each other's rows.
          const existing = yield* store.loadPersonaAssignments()
          const { personas, rows, deleted, renamed } = assignPersonas({
            threadIds,
            existing,
            pool,
            nowMs: yield* Clock.currentTimeMillis,
            preferred: demoPreference
          })
          yield* store.deletePersonaAssignments(deleted)
          yield* store.savePersonaAssignments(rows)
          return { personas, renamed }
        })
      )
    return {
      poolSize: pool.length,
      assignReporting,
      assign: (threadIds) => Effect.map(assignReporting(threadIds), (r) => r.personas)
    }
  })
)
