import * as Native from "@effect/ui-native/Native"
import type { Environment } from "@swa/protocol"
import { Context, Effect, Layer, Ref } from "effect"

export type FeedbackCue =
  | { readonly _tag: "PressToTalkTick" }
  | { readonly _tag: "BargeInSnap" }
  | { readonly _tag: "WaitingChime"; readonly environment: Environment }
  | { readonly _tag: "ThinkingPulse" }
  | { readonly _tag: "ActionConfirmTick" }

export interface FeedbackFakeHandle {
  readonly layer: Layer.Layer<FeedbackService>
  readonly cues: Effect.Effect<ReadonlyArray<FeedbackCue>>
  readonly clear: Effect.Effect<void>
}

/**
 * Tactile haptic + micro-sound choreography wrapping Swift `SWAHapticsAndSound`.
 * Distinct cues for press-to-talk, barge-in interruption, Personal vs Work waiting chimes,
 * thinking synaptic pulse, and zero-confirmation action receipts.
 */
export class FeedbackService extends Context.Service<FeedbackService, {
  readonly pressToTalkTick: Effect.Effect<void>
  readonly bargeInSnap: Effect.Effect<void>
  readonly waitingChime: (env: Environment) => Effect.Effect<void>
  readonly thinkingPulse: Effect.Effect<void>
  readonly actionConfirmTick: Effect.Effect<void>
}>()("swa/FeedbackService") {
  static readonly makeFake = (): Effect.Effect<FeedbackFakeHandle> =>
    Effect.gen(function*() {
      const ref = yield* Ref.make<ReadonlyArray<FeedbackCue>>([])
      const record = (cue: FeedbackCue) => Ref.update(ref, (list) => [...list, cue])

      const service: Context.Service.Shape<typeof FeedbackService> = {
        pressToTalkTick: record({ _tag: "PressToTalkTick" }),
        bargeInSnap: record({ _tag: "BargeInSnap" }),
        waitingChime: (environment) => record({ _tag: "WaitingChime", environment }),
        thinkingPulse: record({ _tag: "ThinkingPulse" }),
        actionConfirmTick: record({ _tag: "ActionConfirmTick" })
      }

      return {
        layer: Layer.succeed(FeedbackService, service),
        cues: Ref.get(ref),
        clear: Ref.set(ref, [])
      }
    })

  static readonly layerFake: Layer.Layer<FeedbackService> = Layer.unwrap(
    Effect.map(FeedbackService.makeFake(), (handle) => handle.layer)
  )

  static readonly layerNative: Layer.Layer<FeedbackService> = Layer.effect(
    FeedbackService,
    Effect.gen(function*() {
      const device = yield* Native.Device
      const getModule = () => device.module("SWAHapticsAndSound")

      return {
        pressToTalkTick: Effect.sync(() => {
          getModule()?.pressToTalkTick?.()
        }),
        bargeInSnap: Effect.sync(() => {
          getModule()?.bargeInSnap?.()
        }),
        waitingChime: (env) =>
          Effect.sync(() => {
            getModule()?.waitingChime?.(env)
          }),
        thinkingPulse: Effect.sync(() => {
          getModule()?.thinkingPulse?.()
        }),
        actionConfirmTick: Effect.sync(() => {
          getModule()?.actionConfirmTick?.()
        })
      }
    })
  )
}
