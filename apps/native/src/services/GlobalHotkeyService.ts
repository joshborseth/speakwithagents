import * as Native from "@effect/ui-native/Native"
import { Context, Effect, Layer, PubSub, Queue, Ref, Stream } from "effect"

export type HotkeyEvent = "down" | "up" | "toggleHandsFree" | "openWindow" | "openSettings"

export interface MenuBarPayload {
  readonly waitingCount: number
  readonly status: string
  readonly colorHex: string
}

export interface GlobalHotkeyFakeHandle {
  readonly layer: Layer.Layer<GlobalHotkeyService>
  readonly emit: (event: HotkeyEvent) => Effect.Effect<void>
  readonly menuBarUpdates: Effect.Effect<ReadonlyArray<MenuBarPayload>>
  readonly clear: Effect.Effect<void>
}

const isHotkeyEvent = (value: unknown): value is HotkeyEvent =>
  value === "down" || value === "up" || value === "toggleHandsFree" || value === "openWindow" ||
  value === "openSettings"

/**
 * macOS global hotkey (Option+Space) + menu bar status item bridge
 * wrapping Swift `SWAMenuBarAndHotkey`.
 */
export class GlobalHotkeyService extends Context.Service<GlobalHotkeyService, {
  readonly hotkeyEvents: Stream.Stream<HotkeyEvent>
  readonly updateMenuBar: (payload: MenuBarPayload) => Effect.Effect<void>
}>()("swa/GlobalHotkeyService") {
  static readonly makeFake = (): Effect.Effect<GlobalHotkeyFakeHandle> =>
    Effect.gen(function*() {
      const pubsub = yield* PubSub.unbounded<HotkeyEvent>()
      const ref = yield* Ref.make<ReadonlyArray<MenuBarPayload>>([])

      const service: Context.Service.Shape<typeof GlobalHotkeyService> = {
        hotkeyEvents: Stream.fromPubSub(pubsub),
        updateMenuBar: (payload) => Ref.update(ref, (list) => [...list, payload])
      }

      return {
        layer: Layer.succeed(GlobalHotkeyService, service),
        emit: (event) => PubSub.publish(pubsub, event).pipe(Effect.asVoid),
        menuBarUpdates: Ref.get(ref),
        clear: Ref.set(ref, [])
      }
    })

  static readonly layerFake: Layer.Layer<GlobalHotkeyService> = Layer.unwrap(
    Effect.map(GlobalHotkeyService.makeFake(), (handle) => handle.layer)
  )

  static readonly layerNative: Layer.Layer<GlobalHotkeyService> = Layer.effect(
    GlobalHotkeyService,
    Effect.gen(function*() {
      const device = yield* Native.Device
      const getModule = () => device.module("SWAMenuBarAndHotkey")

      return {
        hotkeyEvents: Stream.callback<HotkeyEvent>(
          (queue) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                const mod = getModule()
                mod?.addListener?.("SWAHotkeyEvent")
                const off = device.on("SWAHotkeyEvent", (payload: { readonly type?: unknown } | string) => {
                  const candidate = typeof payload === "string" ? payload : payload?.type
                  if (isHotkeyEvent(candidate)) {
                    Queue.offerUnsafe(queue, candidate)
                  }
                })
                return { mod, off }
              }),
              ({ mod, off }) =>
                Effect.sync(() => {
                  off()
                  mod?.removeListeners?.(1)
                })
            ),
          { bufferSize: 16, strategy: "dropping" }
        ),
        updateMenuBar: (payload) =>
          Effect.sync(() => {
            getModule()?.updateMenuBar?.(payload)
          })
      }
    })
  )
}
