import * as Native from "@effect/ui-native/Native"
import type { Environment, VoicePhase } from "@swa/protocol"
import { Context, Effect, Equal, Layer, Ref } from "effect"
import { callVoid } from "./NativeModule.ts"

export interface LiveActivityPayload {
  readonly phase: VoicePhase
  readonly speakerName: string
  readonly threadTitle: string
  readonly environment: Environment | "both" | "offline"
  readonly colorHex: string
  readonly waitingCount: number
  readonly waitingAgentName: string | null
  /**
   * Set while the microphone listens only for the orchestrator's name (`Quiet`), or can't
   * listen (`Reconnecting the microphone…`): the line shown instead of the thread title.
   */
  readonly status: string | null
  /** Quiet: shown as its own phase, `quiet`, which the widget labels "Quiet". */
  readonly quiet: boolean
}

export interface LiveActivityFakeHandle {
  readonly layer: Layer.Layer<LiveActivityService>
  readonly updates: Effect.Effect<ReadonlyArray<LiveActivityPayload>>
  readonly clear: Effect.Effect<void>
}

/**
 * What `SWALiveActivity.sync` reads: the phase lower-cased (`offline`, `muted`, `listening`,
 * `hearing`, `thinking`, `hostspeaking`, `agentspeaking`), or `quiet` (the widget capitalises a
 * token it has no label for), and the speaker as `speakerName`.
 */
export const toNativeLiveActivity = (payload: LiveActivityPayload) => ({
  phase: payload.quiet && payload.phase === "Muted" ? "quiet" : payload.phase.toLowerCase(),
  speakerName: payload.speakerName,
  agentName: payload.speakerName,
  threadTitle: payload.threadTitle,
  caption: payload.waitingAgentName !== null && (payload.phase === "Listening" || payload.phase === "Muted")
    ? `${payload.waitingAgentName} needs you`
    : payload.status ?? payload.threadTitle,
  environment: payload.environment,
  colorHex: payload.colorHex,
  waitingCount: payload.waitingCount,
  waitingAgentName: payload.waitingAgentName
})

/**
 * iOS Dynamic Island + Lock Screen Live Activity bridge wrapping Swift `SWALiveActivity`.
 * Only a changed payload reaches native: ActivityKit rate-limits updates.
 */
export class LiveActivityService extends Context.Service<LiveActivityService, {
  readonly sync: (payload: LiveActivityPayload) => Effect.Effect<void>
}>()("swa/LiveActivityService") {
  static readonly makeFake = (): Effect.Effect<LiveActivityFakeHandle> =>
    Effect.gen(function*() {
      const ref = yield* Ref.make<ReadonlyArray<LiveActivityPayload>>([])
      const service: Context.Service.Shape<typeof LiveActivityService> = {
        sync: (payload) => Ref.update(ref, (list) => [...list, payload])
      }
      return {
        layer: Layer.succeed(LiveActivityService, service),
        updates: Ref.get(ref),
        clear: Ref.set(ref, [])
      }
    })

  static readonly layerFake: Layer.Layer<LiveActivityService> = Layer.unwrap(
    Effect.map(LiveActivityService.makeFake(), (handle) => handle.layer)
  )

  static readonly layerNative: Layer.Layer<LiveActivityService> = Layer.effect(
    LiveActivityService,
    Effect.gen(function*() {
      const device = yield* Native.Device
      const last = yield* Ref.make<LiveActivityPayload | null>(null)
      return {
        sync: (payload) =>
          Ref.getAndSet(last, payload).pipe(
            Effect.flatMap((previous) =>
              previous !== null && Equal.equals(previous, payload)
                ? Effect.void
                : callVoid(device, "SWALiveActivity", "sync", [toNativeLiveActivity(payload)])
            )
          )
      }
    })
  )
}
