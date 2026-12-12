import { Context, Effect, Layer, Ref, Schema, Semaphore, Stream, SubscriptionRef } from "effect"
import { VoiceSession } from "../machine/VoiceMachine.ts"
import { EMPTY_GATEWAY_URLS, type GatewayUrls, hasAnyGateway } from "../settings/gatewayUrl.ts"
import { GatewayClient, GatewayStatus, UNCONFIGURED_STATUS } from "./GatewayClient.ts"
import { GatewaySettingsStore } from "./GatewaySettingsStore.ts"

export const SettingsMode = Schema.Literals(["loading", "unconfigured", "demo", "live"])
export type SettingsMode = typeof SettingsMode.Type

export const GatewaySettingsState = Schema.Struct({
  /**
   * `loading` until saved settings are read; `unconfigured` when nothing is
   * saved and the user hasn't picked demo, which shows the settings screen.
   */
  mode: SettingsMode,
  personalUrl: Schema.NullOr(Schema.String),
  workUrl: Schema.NullOr(Schema.String),
  status: GatewayStatus,
  storage: Schema.NullOr(Schema.Literals(["keychain", "preferences", "memory"])),
  /** The last storage problem, such as a Keychain write that failed. */
  storageError: Schema.NullOr(Schema.String)
})
export type GatewaySettingsState = typeof GatewaySettingsState.Type

export const INITIAL_SETTINGS_STATE: GatewaySettingsState = {
  mode: "loading",
  personalUrl: null,
  workUrl: null,
  status: UNCONFIGURED_STATUS,
  storage: null,
  storageError: null
}

/**
 * Owns which gateways the app talks to. It loads the saved URLs at launch,
 * persists new ones, and switches the `GatewayClient` and `VoiceSession`
 * between live, demo and unconfigured without restarting the app.
 */
export class GatewaySettings extends Context.Service<GatewaySettings, {
  /** The current state, then each change. */
  readonly state: Stream.Stream<GatewaySettingsState>
  readonly current: Effect.Effect<GatewaySettingsState>
  /** Saves both URLs (null clears one) and connects to them. Both null means unconfigured. */
  readonly save: (urls: GatewayUrls) => Effect.Effect<void>
  /** Uses the built-in demo agents for this session; saved URLs are kept. */
  readonly useDemo: Effect.Effect<void>
  /** Forgets both saved URLs and disconnects. */
  readonly clear: Effect.Effect<void>
}>()("swa/GatewaySettings") {
  static readonly make = Effect.gen(function*() {
    const gateway = yield* GatewayClient
    const session = yield* VoiceSession
    const store = yield* GatewaySettingsStore
    const stateRef = yield* SubscriptionRef.make<GatewaySettingsState>(INITIAL_SETTINGS_STATE)
    const lock = yield* Semaphore.make(1)
    const update = (f: (s: GatewaySettingsState) => GatewaySettingsState) => SubscriptionRef.update(stateRef, f)

    // Connect to `urls`, or fall back to the unconfigured screen when both are empty.
    const apply = (urls: GatewayUrls) =>
      Effect.gen(function*() {
        if (hasAnyGateway(urls)) {
          yield* session.reset("live")
          yield* update((s) => ({ ...s, ...urls, mode: "live" }))
          yield* gateway.configure(urls)
        } else {
          yield* gateway.configure({})
          yield* session.reset("none")
          yield* update((s) => ({ ...s, ...urls, mode: "unconfigured" }))
        }
      })

    yield* gateway.status.pipe(
      Stream.runForEach((status) => update((s) => ({ ...s, status }))),
      Effect.forkScoped
    )

    const startDemo = Effect.gen(function*() {
      yield* gateway.configure({})
      yield* session.reset("demo")
      yield* update((s) => ({ ...s, mode: "demo" }))
    })

    const load = lock.withPermits(1)(
      store.load.pipe(
        Effect.matchEffect({
          onSuccess: (saved) => {
            const urls = { personalUrl: saved.personalUrl, workUrl: saved.workUrl }
            return update((s) => ({ ...s, storage: saved.storage, personalUrl: urls.personalUrl, workUrl: urls.workUrl }))
              .pipe(
                Effect.andThen(
                  saved.e2e !== null
                    // Launched for the end-to-end test: its gateway, for this launch only (never saved).
                    ? apply({ personalUrl: saved.e2e.gatewayUrl, workUrl: null })
                    // Launched with `-swa.demo YES` and nothing saved: straight to the demo agents.
                    : saved.demo && !hasAnyGateway(urls)
                    ? startDemo
                    : apply(urls)
                )
              )
          },
          onFailure: (error) =>
            update((s) => ({ ...s, storageError: `Couldn't read saved gateways: ${error.message}` })).pipe(
              Effect.andThen(apply(EMPTY_GATEWAY_URLS))
            )
        })
      )
    )
    // Load without holding up the first frame; the screen shows `loading` meanwhile.
    yield* Effect.forkScoped(load)

    return {
      state: SubscriptionRef.changes(stateRef),
      current: SubscriptionRef.get(stateRef),
      save: (urls) =>
        lock.withPermits(1)(
          Effect.gen(function*() {
            const saved = yield* Effect.result(hasAnyGateway(urls) ? store.save(urls) : store.clear)
            if (saved._tag === "Success") {
              const storage = saved.success
              yield* update((s) => ({ ...s, storage: storage ?? s.storage, storageError: null }))
            } else {
              // Still connect for this session; say the URLs won't survive a relaunch.
              yield* update((s) => ({
                ...s,
                storageError: `Couldn't save for next launch: ${saved.failure.message}`
              }))
            }
            yield* apply(urls)
          })
        ),
      useDemo: lock.withPermits(1)(startDemo),
      clear: lock.withPermits(1)(
        Effect.gen(function*() {
          const cleared = yield* Effect.result(store.clear)
          yield* update((s) => ({
            ...s,
            storageError: cleared._tag === "Failure" ? `Couldn't clear saved gateways: ${cleared.failure.message}` : null
          }))
          yield* apply(EMPTY_GATEWAY_URLS)
        })
      )
    } satisfies Context.Service.Shape<typeof GatewaySettings>
  })

  static readonly layer: Layer.Layer<GatewaySettings, never, GatewayClient | VoiceSession | GatewaySettingsStore> =
    Layer.effect(GatewaySettings, GatewaySettings.make)

  /** A fixed state for screen tests that don't exercise settings; actions are recorded. */
  static readonly makeFake = (
    initial: Partial<GatewaySettingsState> = {}
  ): Effect.Effect<GatewaySettingsFakeHandle> =>
    Effect.gen(function*() {
      const stateRef = yield* SubscriptionRef.make<GatewaySettingsState>({
        ...INITIAL_SETTINGS_STATE,
        mode: "demo",
        ...initial
      })
      const actionsRef = yield* Ref.make<ReadonlyArray<string>>([])
      const record = (action: string) => Ref.update(actionsRef, (list) => [...list, action])
      return {
        layer: Layer.succeed(GatewaySettings, {
          state: SubscriptionRef.changes(stateRef),
          current: SubscriptionRef.get(stateRef),
          save: () => record("save"),
          useDemo: record("useDemo"),
          clear: record("clear")
        }),
        setState: (f) => SubscriptionRef.update(stateRef, f),
        actions: Ref.get(actionsRef)
      }
    })
}

export interface GatewaySettingsFakeHandle {
  readonly layer: Layer.Layer<GatewaySettings>
  readonly setState: (f: (s: GatewaySettingsState) => GatewaySettingsState) => Effect.Effect<void>
  readonly actions: Effect.Effect<ReadonlyArray<string>>
}
