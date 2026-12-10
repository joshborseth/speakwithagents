import * as Native from "@effect/ui-native/Native"
import type { Environment, VoicePhase } from "@swa/protocol"
import { Context, Effect, Layer, Ref } from "effect"

export interface LiveActivityPayload {
  readonly phase: VoicePhase
  readonly speakerName: string
  readonly threadTitle: string
  readonly environment: Environment | "both" | "offline"
  readonly colorHex: string
  readonly waitingCount: number
  readonly waitingAgentName: string | null
}

export interface LiveActivityFakeHandle {
  readonly layer: Layer.Layer<LiveActivityService>
  readonly updates: Effect.Effect<ReadonlyArray<LiveActivityPayload>>
  readonly clear: Effect.Effect<void>
}

/**
 * iOS Dynamic Island + Lock Screen Live Activity bridge wrapping Swift `SWALiveActivity`.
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
      return {
        sync: (payload) =>
          Effect.sync(() => {
            device.module("SWALiveActivity")?.sync?.(payload)
          })
      }
    })
  )
}
