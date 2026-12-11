import { Context, Effect } from "effect"

/** Source of fresh ids (utterances, receipts, log entries). Tests replace it for stable ids. */
export const Ids = Context.Reference<{ readonly next: Effect.Effect<string> }>("swa/Ids", {
  defaultValue: () => ({ next: Effect.sync(() => crypto.randomUUID()) })
})

export const nextId: Effect.Effect<string> = Effect.gen(function*() {
  const ids = yield* Ids
  return yield* ids.next
})
