import { ALL_AGENT_PERSONAS, type Persona } from "@swa/protocol"
import { Clock, Context, Effect, Layer, Semaphore } from "effect"
import { GatewayStore, type PersonaAssignmentRow } from "../store/GatewayStore.ts"

/**
 * Pure persona assignment for one listing.
 *
 * - `threadIds` is the listing, in priority order (most relevant first). It must not be longer
 *   than `pool`; callers cap the listing at the pool size.
 * - A thread keeps its stored persona unless another thread in the same listing holds it with an
 *   older assignment; then it is reassigned.
 * - A new assignment prefers a persona nobody has ever held, then the one whose holders were seen
 *   least recently, and never one already used in this listing.
 *
 * Returns the persona per thread plus the rows to persist (new, changed, or seen again).
 */
export const assignPersonas = (args: {
  readonly threadIds: ReadonlyArray<string>
  readonly existing: ReadonlyArray<PersonaAssignmentRow>
  readonly pool: ReadonlyArray<Persona>
  readonly nowMs: number
  readonly preferred?: (threadId: string) => string | undefined
}): { readonly personas: ReadonlyMap<string, Persona>; readonly rows: ReadonlyArray<PersonaAssignmentRow> } => {
  const { threadIds, existing, pool, nowMs } = args
  const poolById = new Map(pool.map((p) => [p.id, p]))
  const byThread = new Map(existing.map((r) => [r.threadId, r]))
  const ids = [...new Set(threadIds)].slice(0, pool.length)

  const claimed = new Map<string, string>() // personaId -> threadId
  const result = new Map<string, Persona>()
  const rows: Array<PersonaAssignmentRow> = []

  // 1. Keep stored assignments; on a clash inside this listing the older assignment wins.
  const keepers = ids
    .map((id) => byThread.get(id))
    .filter((r): r is PersonaAssignmentRow => r !== undefined && poolById.has(r.personaId))
    .sort((a, b) => a.assignedAtMs - b.assignedAtMs)
  for (const r of keepers) {
    if (claimed.has(r.personaId)) continue
    claimed.set(r.personaId, r.threadId)
    result.set(r.threadId, poolById.get(r.personaId)!)
    rows.push({ ...r, lastSeenAtMs: nowMs })
  }

  // 2. Assign the rest.
  const lastSeenByPersona = new Map<string, number>()
  for (const r of existing) {
    lastSeenByPersona.set(r.personaId, Math.max(lastSeenByPersona.get(r.personaId) ?? 0, r.lastSeenAtMs))
  }
  for (const id of ids) {
    if (result.has(id)) continue
    const free = pool.filter((p) => !claimed.has(p.id))
    const preferredId = args.preferred?.(id)
    const pick =
      (preferredId ? free.find((p) => p.id === preferredId) : undefined) ??
      free.find((p) => !lastSeenByPersona.has(p.id)) ??
      [...free].sort((a, b) => (lastSeenByPersona.get(a.id) ?? 0) - (lastSeenByPersona.get(b.id) ?? 0))[0]
    if (!pick) break
    claimed.set(pick.id, id)
    result.set(id, pick)
    lastSeenByPersona.set(pick.id, nowMs)
    rows.push({ threadId: id, personaId: pick.id, assignedAtMs: nowMs, lastSeenAtMs: nowMs })
  }

  return { personas: result, rows }
}

/** Demo threads are named after their persona ("thread-george"); keep that mapping. */
const demoPreference = (threadId: string): string | undefined => {
  const lower = threadId.toLowerCase()
  return ALL_AGENT_PERSONAS.find((p) => lower === `thread-${p.id}`)?.id
}

export class PersonaRegistry extends Context.Service<PersonaRegistry, {
  readonly poolSize: number
  /** Personas for one listing: unique within it and stable across restarts. */
  readonly assign: (threadIds: ReadonlyArray<string>) => Effect.Effect<ReadonlyMap<string, Persona>>
}>()("swa/PersonaRegistry") {}

export const PersonaRegistryLive: Layer.Layer<PersonaRegistry, never, GatewayStore> = Layer.effect(
  PersonaRegistry,
  Effect.gen(function*() {
    const store = yield* GatewayStore
    const lock = yield* Semaphore.make(1)
    return {
      poolSize: ALL_AGENT_PERSONAS.length,
      assign: (threadIds) =>
        lock.withPermits(1)(
          Effect.gen(function*() {
            // Load, assign and save under one lock, so concurrent listings never hand out the
            // same persona twice or overwrite each other's rows.
            const existing = yield* store.loadPersonaAssignments()
            const { personas, rows } = assignPersonas({
              threadIds,
              existing,
              pool: ALL_AGENT_PERSONAS,
              nowMs: yield* Clock.currentTimeMillis,
              preferred: demoPreference
            })
            yield* store.savePersonaAssignments(rows)
            return personas
          })
        )
    }
  })
)
