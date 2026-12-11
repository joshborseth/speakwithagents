import { Events } from "@swa/protocol"
import { Context, Effect, Layer } from "effect"
import { storeId, writeSpeech } from "./EventLogServerLayer.ts"

export type SpeechEntry =
  | { readonly event: "UserSaid"; readonly payload: Events.UserSaidPayload }
  | { readonly event: "HostReplied"; readonly payload: Events.HostRepliedPayload }
  | { readonly event: "AgentSpoke"; readonly payload: Events.AgentSpokePayload }
  | { readonly event: "ActionExecuted"; readonly payload: Events.ActionExecutedPayload }

/**
 * Appends to the durable speech log (`Events.SpeechLog`, served on `/eventlog`). `record`
 * never fails: a failed write is logged as a warning and the voice path carries on.
 */
export class SpeechJournal extends Context.Service<SpeechJournal, {
  readonly record: (entry: SpeechEntry) => Effect.Effect<void>
}>()("swa/SpeechJournal") {}

export const SpeechJournalLive = Layer.effect(
  SpeechJournal,
  Effect.gen(function*() {
    const write = yield* writeSpeech
    const persist = (entry: SpeechEntry) => {
      switch (entry.event) {
        case "UserSaid":
          return write({ storeId, event: "UserSaid", payload: entry.payload })
        case "HostReplied":
          return write({ storeId, event: "HostReplied", payload: entry.payload })
        case "AgentSpoke":
          return write({ storeId, event: "AgentSpoke", payload: entry.payload })
        case "ActionExecuted":
          return write({ storeId, event: "ActionExecuted", payload: entry.payload })
      }
    }
    return SpeechJournal.of({
      record: (entry) =>
        persist(entry).pipe(
          Effect.asVoid,
          Effect.catch((e) => Effect.logWarning(`[eventlog] could not record ${entry.event}: ${e.message}`)),
          Effect.withSpan("SpeechJournal.record", { attributes: { event: entry.event } })
        )
    })
  })
)
