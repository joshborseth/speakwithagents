import * as Native from "@effect/ui-native/Native"
import { AgentId, type Environment } from "@swa/protocol"
import { Context, Effect, Equal, Layer, PubSub, Ref, Result, Schema, Stream } from "effect"
import { callVoid, events } from "./NativeModule.ts"

/**
 * What the Mac menu bar and the global Option+Space hotkey ask for.
 * `SetHandsFree.enabled` is the state the menu's switch now shows.
 */
export type HotkeyEvent =
  | { readonly _tag: "TalkDown" }
  | { readonly _tag: "TalkUp" }
  | { readonly _tag: "SetHandsFree"; readonly enabled: boolean | null }
  | { readonly _tag: "OpenWindow" }
  | { readonly _tag: "OpenSettings" }
  | { readonly _tag: "SelectAgent"; readonly agentId: AgentId }

export const HotkeyEvent: {
  readonly TalkDown: HotkeyEvent
  readonly TalkUp: HotkeyEvent
  readonly OpenWindow: HotkeyEvent
  readonly OpenSettings: HotkeyEvent
  readonly SetHandsFree: (enabled: boolean | null) => HotkeyEvent
  readonly SelectAgent: (agentId: AgentId) => HotkeyEvent
} = {
  TalkDown: { _tag: "TalkDown" },
  TalkUp: { _tag: "TalkUp" },
  OpenWindow: { _tag: "OpenWindow" },
  OpenSettings: { _tag: "OpenSettings" },
  SetHandsFree: (enabled) => ({ _tag: "SetHandsFree", enabled }),
  SelectAgent: (agentId) => ({ _tag: "SelectAgent", agentId })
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
  readonly clear: Effect.Effect<void>
}

const MODULE = "SWAMenuBarAndHotkey"

/** `SWAHotkeyEvent`: `{ type: "down" | "up" | "toggleHandsFree" | "openWindow" | "openSettings", enabled? }`. */
const NativeHotkeyEvent = Schema.Struct({
  type: Schema.String,
  enabled: Schema.optionalKey(Schema.Boolean)
})

/** `swaMenuAction`: `{ action: "selectAgent", agentId }` (its `toggleHandsFree` and `openWindow` repeat `SWAHotkeyEvent`). */
const NativeMenuAction = Schema.Struct({
  action: Schema.String,
  agentId: Schema.optionalKey(AgentId)
})

export const decodeHotkey = (event: typeof NativeHotkeyEvent.Type): HotkeyEvent | null => {
  switch (event.type) {
    case "down":
      return HotkeyEvent.TalkDown
    case "up":
      return HotkeyEvent.TalkUp
    case "toggleHandsFree":
      return HotkeyEvent.SetHandsFree(event.enabled ?? null)
    case "openWindow":
      return HotkeyEvent.OpenWindow
    case "openSettings":
      return HotkeyEvent.OpenSettings
    default:
      return null
  }
}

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
      const last = yield* Ref.make<MenuBarPayload | null>(null)
      const hotkeys = events(device, MODULE, "SWAHotkeyEvent", NativeHotkeyEvent, {
        bufferSize: 16,
        strategy: "dropping"
      }).pipe(Stream.filterMap((event) => {
        const decoded = decodeHotkey(event)
        return decoded === null ? Result.failVoid : Result.succeed(decoded)
      }))
      const menuActions = events(device, MODULE, "swaMenuAction", NativeMenuAction, {
        bufferSize: 16,
        strategy: "dropping"
      }).pipe(Stream.filterMap((event) =>
        event.action === "selectAgent" && event.agentId !== undefined
          ? Result.succeed(HotkeyEvent.SelectAgent(event.agentId))
          : Result.failVoid
      ))

      return {
        hotkeyEvents: Stream.merge(hotkeys, menuActions),
        updateMenuBar: (payload) =>
          Ref.getAndSet(last, payload).pipe(
            Effect.flatMap((previous) =>
              previous !== null && Equal.equals(previous, payload)
                ? Effect.void
                : callVoid(device, MODULE, "updateMenuBar", [payload])
            )
          )
      }
    })
  )
}
