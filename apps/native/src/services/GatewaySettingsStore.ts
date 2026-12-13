import * as Native from "@effect/ui-native/Native"
import { Context, Effect, Layer, Ref, Schema } from "effect"
import { EMPTY_GATEWAY_URLS, type GatewayUrls } from "../settings/gatewayUrl.ts"
import { callPromise, NativeCallError } from "./NativeModule.ts"

/**
 * Where the URLs ended up: the Keychain, or app preferences when the Keychain
 * refused the item (an unsigned build without a keychain entitlement).
 */
export type StorageKind = "keychain" | "preferences" | "memory"

/**
 * The app was launched for the end-to-end test (`-swa.e2e.gatewayUrl`, see
 * `SWAE2E` in SWAGatewaySettings.swift): connect to `gatewayUrl` (a loopback
 * gateway; native checked the host) for this launch only, and, with `talk`,
 * follow one voice turn (the microphone plays a test clip when capture starts).
 */
export interface E2ELaunch {
  readonly gatewayUrl: string
  readonly talk: boolean
}

export interface StoredGatewaySettings extends GatewayUrls {
  readonly storage: StorageKind
  /**
   * The app was launched with `-swa.demo YES` (CI screenshots): with no saved
   * gateway it starts straight on the demo agents.
   */
  readonly demo: boolean
  readonly e2e: E2ELaunch | null
}

/** The settings store failed; `message` says why. */
export type GatewaySettingsStoreError = NativeCallError
export const GatewaySettingsStoreError = NativeCallError

const MODULE = "SWAGatewaySettings"

const OptionalUrl = Schema.optionalKey(Schema.NullOr(Schema.String))

/** `SWAGatewaySettings.load()`: missing keys mean not set. */
export const NativeLoadResult = Schema.Struct({
  personalUrl: OptionalUrl,
  workUrl: OptionalUrl,
  storage: Schema.optionalKey(Schema.NullOr(Schema.String)),
  demo: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  e2e: Schema.optionalKey(Schema.NullOr(Schema.Struct({
    gatewayUrl: Schema.String,
    talk: Schema.optionalKey(Schema.NullOr(Schema.Boolean))
  })))
})

/** `SWAGatewaySettings.save()`. */
const NativeSaveResult = Schema.NullOr(Schema.Struct({ storage: Schema.optionalKey(Schema.NullOr(Schema.String)) }))

const asUrl = (value: string | null | undefined): string | null =>
  value !== null && value !== undefined && value.length > 0 ? value : null

const asStorage = (value: string | null | undefined): StorageKind =>
  value === "preferences" ? "preferences" : "keychain"

export const fromNativeLoad = (raw: typeof NativeLoadResult.Type): StoredGatewaySettings => ({
  personalUrl: asUrl(raw.personalUrl),
  workUrl: asUrl(raw.workUrl),
  storage: asStorage(raw.storage),
  demo: raw.demo === true,
  e2e: raw.e2e !== null && raw.e2e !== undefined && raw.e2e.gatewayUrl.length > 0
    ? { gatewayUrl: raw.e2e.gatewayUrl, talk: raw.e2e.talk === true }
    : null
})

export interface GatewaySettingsStoreFakeHandle {
  readonly layer: Layer.Layer<GatewaySettingsStore>
  readonly stored: Effect.Effect<GatewayUrls>
  readonly saves: Effect.Effect<number>
  readonly failSaves: (fail: boolean) => Effect.Effect<void>
}

/**
 * Persists the Personal and Work gateway URLs across launches through the
 * Swift `SWAGatewaySettings` module (Keychain, since each URL carries its
 * token).
 */
export class GatewaySettingsStore extends Context.Service<GatewaySettingsStore, {
  readonly load: Effect.Effect<StoredGatewaySettings, GatewaySettingsStoreError>
  readonly save: (urls: GatewayUrls) => Effect.Effect<StorageKind, GatewaySettingsStoreError>
  readonly clear: Effect.Effect<void, GatewaySettingsStoreError>
}>()("swa/GatewaySettingsStore") {
  static readonly makeFake = (
    initial: GatewayUrls = EMPTY_GATEWAY_URLS,
    options: { readonly demo?: boolean | undefined; readonly e2e?: E2ELaunch | undefined } = {}
  ): Effect.Effect<GatewaySettingsStoreFakeHandle> =>
    Effect.gen(function*() {
      const storedRef = yield* Ref.make<GatewayUrls>(initial)
      const savesRef = yield* Ref.make(0)
      const failRef = yield* Ref.make(false)

      const service: Context.Service.Shape<typeof GatewaySettingsStore> = {
        load: Effect.map(Ref.get(storedRef), (urls) => ({
          ...urls,
          storage: "memory",
          demo: options.demo === true,
          e2e: options.e2e ?? null
        })),
        save: (urls) =>
          Effect.gen(function*() {
            if (yield* Ref.get(failRef)) {
              return yield* new NativeCallError({
                module: MODULE,
                method: "save",
                code: null,
                cause: new Error("Keychain write failed")
              })
            }
            yield* Ref.set(storedRef, urls)
            yield* Ref.update(savesRef, (n) => n + 1)
            return "memory" as const
          }),
        clear: Ref.set(storedRef, EMPTY_GATEWAY_URLS)
      }

      return {
        layer: Layer.succeed(GatewaySettingsStore, service),
        stored: Ref.get(storedRef),
        saves: Ref.get(savesRef),
        failSaves: (fail) => Ref.set(failRef, fail)
      }
    })

  static readonly layerFake: Layer.Layer<GatewaySettingsStore> = Layer.unwrap(
    Effect.map(GatewaySettingsStore.makeFake(), (handle) => handle.layer)
  )

  static readonly layerNative: Layer.Layer<GatewaySettingsStore> = Layer.effect(
    GatewaySettingsStore,
    Effect.gen(function*() {
      const device = yield* Native.Device
      return {
        load: callPromise(device, MODULE, "load", [], NativeLoadResult).pipe(Effect.map(fromNativeLoad)),
        save: (urls) =>
          callPromise(device, MODULE, "save", [{
            personalUrl: urls.personalUrl ?? "",
            workUrl: urls.workUrl ?? ""
          }], NativeSaveResult).pipe(Effect.map((raw) => asStorage(raw?.storage))),
        clear: callPromise(device, MODULE, "clear", [], Schema.Unknown).pipe(Effect.asVoid)
      }
    })
  )
}

export interface PasteboardFakeHandle {
  readonly layer: Layer.Layer<Pasteboard>
  readonly setText: (text: string | null) => Effect.Effect<void>
}

/**
 * Reads plain text from the system clipboard (UIPasteboard / NSPasteboard)
 * through `SWAGatewaySettings`, for the settings screen's Paste buttons and the first-run
 * screen's pairing by itself (native reads nothing when the clipboard holds no text).
 */
export class Pasteboard extends Context.Service<Pasteboard, {
  readonly readText: Effect.Effect<string | null, GatewaySettingsStoreError>
}>()("swa/Pasteboard") {
  static readonly makeFake = (initial: string | null = null): Effect.Effect<PasteboardFakeHandle> =>
    Effect.gen(function*() {
      const ref = yield* Ref.make<string | null>(initial)
      return {
        layer: Layer.succeed(Pasteboard, { readText: Ref.get(ref) }),
        setText: (text) => Ref.set(ref, text)
      }
    })

  static readonly layerNative: Layer.Layer<Pasteboard> = Layer.effect(
    Pasteboard,
    Effect.gen(function*() {
      const device = yield* Native.Device
      return {
        readText: callPromise(device, MODULE, "readClipboard", [], Schema.NullishOr(Schema.String)).pipe(
          Effect.map((text) => (text !== null && text !== undefined && text.length > 0 ? text : null))
        )
      }
    })
  )
}
