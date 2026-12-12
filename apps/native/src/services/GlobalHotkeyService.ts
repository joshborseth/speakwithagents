import * as Native from "@effect/ui-native/Native"
import type { Environment } from "@swa/protocol"
import { Context, Effect, Equal, Layer, PubSub, Ref, Result, Schema, Stream } from "effect"
import { callVoid, events } from "./NativeModule.ts"

/**
 * What the Mac menu bar and the global Option+Space hotkey ask for.
 * - `ToggleMute`: the hotkey was pressed (its release is ignored).
 * - `SetLive`: the menu's listening switch; `live` is the state it now shows (null: toggle).
 * - `OpenWindow` / `OpenSettings` / `OpenTranscript`: menu items, handled by the UI.
 */
export type HotkeyEvent =
  | { readonly _tag: "ToggleMute" }
  | { readonly _tag: "SetLive"; readonly live: boolean | null }
  | { readonly _tag: "OpenWindow" }
  | { readonly _tag: "OpenSettings" }
  | { readonly _tag: "OpenTranscript" }

export const HotkeyEvent: {
  readonly ToggleMute: HotkeyEvent
  readonly OpenWindow: HotkeyEvent
  readonly OpenSettings: HotkeyEvent
  readonly OpenTranscript: HotkeyEvent
  readonly SetLive: (live: boolean | null) => HotkeyEvent
} = {
  ToggleMute: { _tag: "ToggleMute" },
  OpenWindow: { _tag: "OpenWindow" },
  OpenSettings: { _tag: "OpenSettings" },
  OpenTranscript: { _tag: "OpenTranscript" },
  SetLive: (live) => ({ _tag: "SetLive", live })
}

export interface MenuBarWaitingAgent {
  readonly id: string
  readonly name: string
  readonly thread: string
  readonly environment: Environment
  readonly colorHex: string
}

/** What `SWAMenuBarAndHotkey.updateMenuBar` reads. */
export interface MenuBarPayload {
  readonly waitingCount: number
  readonly status: string
  readonly colorHex: string
  readonly handsFree: boolean
  readonly waitingAgents: ReadonlyArray<MenuBarWaitingAgent>
}

export interface GlobalHotkeyFakeHandle {
  readonly layer: Layer.Layer<GlobalHotkeyService>
  readonly emit: (event: HotkeyEvent) => Effect.Effect<void>
  readonly menuBarUpdates: Effect.Effect<ReadonlyArray<MenuBarPayload>>
  /** How many times `openMainWindow` ran. */
  readonly windowOpens: Effect.Effect<number>
  readonly clear: Effect.Effect<void>
}

const MODULE = "SWAMenuBarAndHotkey"

/**
 * `SWAHotkeyEvent`: `{ type: "down" | "up" | "toggleHandsFree" | "openWindow" | "openSettings" |
 * "openTranscript", enabled? }`. `toggleHandsFree.enabled` true means listening.
 */
const NativeHotkeyEvent = Schema.Struct({
  type: Schema.String,
  enabled: Schema.optionalKey(Schema.Boolean)
})

export const decodeHotkey = (event: typeof NativeHotkeyEvent.Type): HotkeyEvent | null => {
  switch (event.type) {
    case "down":
      return HotkeyEvent.ToggleMute
    case "toggleHandsFree":
      return HotkeyEvent.SetLive(event.enabled ?? null)
    case "openWindow":
      return HotkeyEvent.OpenWindow
    case "openSettings":
      return HotkeyEvent.OpenSettings
    case "openTranscript":
      return HotkeyEvent.OpenTranscript
    default:
      return null
  }
}

/**
 * macOS global hotkey (Option+Space: mute or unmute) + menu bar status item bridge
 * wrapping Swift `SWAMenuBarAndHotkey`.
 */
export class GlobalHotkeyService extends Context.Service<GlobalHotkeyService, {
  readonly hotkeyEvents: Stream.Stream<HotkeyEvent>
  readonly updateMenuBar: (payload: MenuBarPayload) => Effect.Effect<void>
  /** Brings the Mac window forward (it also sends `openWindow`, which nothing acts on). Nothing on iOS. */
  readonly openMainWindow: Effect.Effect<void>
}>()("swa/GlobalHotkeyService") {
  static readonly makeFake = (): Effect.Effect<GlobalHotkeyFakeHandle> =>
    Effect.gen(function*() {
      const pubsub = yield* PubSub.unbounded<HotkeyEvent>()
      const ref = yield* Ref.make<ReadonlyArray<MenuBarPayload>>([])
      const opens = yield* Ref.make(0)

      const service: Context.Service.Shape<typeof GlobalHotkeyService> = {
        hotkeyEvents: Stream.fromPubSub(pubsub),
        updateMenuBar: (payload) => Ref.update(ref, (list) => [...list, payload]),
        openMainWindow: Ref.update(opens, (n) => n + 1)
      }

      return {
        layer: Layer.succeed(GlobalHotkeyService, service),
        emit: (event) => PubSub.publish(pubsub, event).pipe(Effect.asVoid),
        menuBarUpdates: Ref.get(ref),
        windowOpens: Ref.get(opens),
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
      const last = yield* Ref.make<MenuBarPayload | null>(null)
      const hotkeys = events(device, MODULE, "SWAHotkeyEvent", NativeHotkeyEvent, {
        bufferSize: 16,
        strategy: "dropping"
      }).pipe(Stream.filterMap((event) => {
        const decoded = decodeHotkey(event)
        return decoded === null ? Result.failVoid : Result.succeed(decoded)
      }))

      return {
        hotkeyEvents: hotkeys,
        updateMenuBar: (payload) =>
          Ref.getAndSet(last, payload).pipe(
            Effect.flatMap((previous) =>
              previous !== null && Equal.equals(previous, payload)
                ? Effect.void
                : callVoid(device, MODULE, "updateMenuBar", [payload])
            )
          ),
        openMainWindow: callVoid(device, MODULE, "openMainWindow")
      }
    })
  )
}
