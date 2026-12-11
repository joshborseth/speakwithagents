import * as Native from "@effect/ui-native/Native"
import { Context, Data, Effect, Layer, Ref } from "effect"
import { EMPTY_GATEWAY_URLS, type GatewayUrls } from "../settings/gatewayUrl.ts"

/**
 * Where the URLs ended up: the Keychain, or app preferences when the Keychain
 * refused the item (an unsigned build without a keychain entitlement).
 */
export type StorageKind = "keychain" | "preferences" | "memory"

export interface StoredGatewaySettings extends GatewayUrls {
  readonly storage: StorageKind
}

export class GatewaySettingsStoreError extends Data.TaggedError("GatewaySettingsStoreError")<{
  readonly method: string
  readonly cause: unknown
}> {
  override get message() {
    const cause = this.cause as { readonly message?: unknown } | undefined
    return typeof cause?.message === "string" ? cause.message : `${this.method} failed`
  }
}

const MODULE = "SWAGatewaySettings"

const callNative = <A>(
  method: string,
  call: (module: any) => Promise<A> | undefined
): Effect.Effect<A, GatewaySettingsStoreError> =>
  Native.Device.use((device) =>
    Effect.tryPromise({
      try: () => {
        const native = device.module(MODULE)
        return (native && call(native)) ??
          Promise.reject(new Error(`${MODULE}.${method} isn't available in this build`))
      },
      catch: (cause) => new GatewaySettingsStoreError({ method, cause })
    })
  )

const asUrl = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null

const asStorage = (value: unknown): StorageKind =>
  value === "keychain" || value === "preferences" ? value : "keychain"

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
  static readonly makeFake = (initial: GatewayUrls = EMPTY_GATEWAY_URLS): Effect.Effect<GatewaySettingsStoreFakeHandle> =>
    Effect.gen(function*() {
      const storedRef = yield* Ref.make<GatewayUrls>(initial)
      const savesRef = yield* Ref.make(0)
      const failRef = yield* Ref.make(false)

      const service: Context.Service.Shape<typeof GatewaySettingsStore> = {
        load: Effect.map(Ref.get(storedRef), (urls) => ({ ...urls, storage: "memory" as const })),
        save: (urls) =>
          Effect.gen(function*() {
            if (yield* Ref.get(failRef)) {
              return yield* new GatewaySettingsStoreError({ method: "save", cause: new Error("Keychain write failed") })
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

  static readonly layerNative: Layer.Layer<GatewaySettingsStore> = Layer.succeed(GatewaySettingsStore, {
    load: callNative("load", (m) => m.load?.()).pipe(
      Effect.map((raw: any): StoredGatewaySettings => ({
        personalUrl: asUrl(raw?.personalUrl),
        workUrl: asUrl(raw?.workUrl),
        storage: asStorage(raw?.storage)
      }))
    ),
    save: (urls) =>
      callNative("save", (m) =>
        m.save?.({
          personalUrl: urls.personalUrl ?? "",
          workUrl: urls.workUrl ?? ""
        })).pipe(Effect.map((raw: any) => asStorage(raw?.storage))),
    clear: callNative("clear", (m) => m.clear?.()).pipe(Effect.asVoid)
  })
}

export interface PasteboardFakeHandle {
  readonly layer: Layer.Layer<Pasteboard>
  readonly setText: (text: string | null) => Effect.Effect<void>
}

/**
 * Reads plain text from the system clipboard (UIPasteboard / NSPasteboard)
 * through `SWAGatewaySettings`, for the settings screen's Paste buttons.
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

  static readonly layerNative: Layer.Layer<Pasteboard> = Layer.succeed(Pasteboard, {
    readText: callNative("readClipboard", (m) => m.readClipboard?.()).pipe(
      Effect.map((text: unknown) => (typeof text === "string" && text.length > 0 ? text : null))
    )
  })
}
