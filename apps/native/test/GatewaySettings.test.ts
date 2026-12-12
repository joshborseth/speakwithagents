import { describe, expect, it } from "@effect/vitest"
import { TestDevice } from "@effect/ui-native/testing"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { Locator, Play, TestHost } from "effect/ui/testing"
import { ApplyGatewaySettings, DispatchVoiceAction, Home, ReadPasteboard } from "../src/App.ts"
import { DEMO_AGENTS, VoiceSession } from "../src/machine/VoiceMachine.ts"
import { AudioBridge } from "../src/services/AudioBridge.ts"
import { FeedbackService } from "../src/services/FeedbackService.ts"
import { GatewayClient } from "../src/services/GatewayClient.ts"
import { GatewaySettings } from "../src/services/GatewaySettings.ts"
import { type E2ELaunch, GatewaySettingsStore, Pasteboard } from "../src/services/GatewaySettingsStore.ts"
import { GlobalHotkeyService, HotkeyEvent } from "../src/services/GlobalHotkeyService.ts"
import { LiveActivityService } from "../src/services/LiveActivityService.ts"
import { EMPTY_GATEWAY_URLS, type GatewayUrls } from "../src/settings/gatewayUrl.ts"

const PERSONAL = "wss://personal-gateway.example:8443/rpc?token=personal-token-0001"
const WORK = "wss://work-gateway.example/rpc?token=work-token-000000002"

const flush = Effect.gen(function*() {
  yield* Effect.yieldNow
  yield* TestClock.adjust("1 millis")
  yield* Effect.yieldNow
})

/** The real settings, session and app wiring over fake native services and a fake gateway. */
const makeEnv = (
  options: {
    readonly stored?: GatewayUrls
    readonly clipboard?: string | null
    readonly demo?: boolean
    readonly e2e?: E2ELaunch
  } = {}
) =>
  Effect.gen(function*() {
    const audio = yield* AudioBridge.makeFake()
    const feedback = yield* FeedbackService.makeFake()
    const liveActivity = yield* LiveActivityService.makeFake()
    const hotkey = yield* GlobalHotkeyService.makeFake()
    const gateway = yield* GatewayClient.makeFake()
    const store = yield* GatewaySettingsStore.makeFake(options.stored ?? EMPTY_GATEWAY_URLS, {
      demo: options.demo,
      e2e: options.e2e
    })
    const pasteboard = yield* Pasteboard.makeFake(options.clipboard ?? null)

    const platform = Layer.mergeAll(
      audio.layer,
      feedback.layer,
      liveActivity.layer,
      hotkey.layer,
      gateway.layer,
      store.layer,
      pasteboard.layer
    )
    const session = VoiceSession.layer.pipe(Layer.provideMerge(platform))
    const settings = GatewaySettings.layer.pipe(Layer.provideMerge(session))
    const services = Layer.mergeAll(DispatchVoiceAction.layer, ApplyGatewaySettings.layer, ReadPasteboard.layer).pipe(
      Layer.provideMerge(settings)
    )
    return { audio, gateway, store, pasteboard, hotkey, services }
  })

/**
 * TestHost goes beneath the app's services so their fibers run on its
 * scheduler and `settle` waits for them; merged beside it they ran on the
 * default scheduler and `settle` could return before the saved settings loaded.
 */
const underTestHost = <A, E, R>(services: Layer.Layer<A, E, R>) =>
  services.pipe(Layer.provideMerge(Layer.merge(TestHost.layer(), TestDevice.layer("ios"))))

describe("GatewaySettings service", () => {
  it.effect("the -swa.demo launch flag starts straight in demo when nothing is saved", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv({ demo: true })
      yield* Effect.gen(function*() {
        const settings = yield* GatewaySettings
        const session = yield* VoiceSession
        yield* flush
        expect((yield* settings.current).mode).toBe("demo")
        expect(yield* session.mode).toBe("demo")
        expect((yield* session.snapshot).agents.length).toBe(DEMO_AGENTS.length)
        expect(yield* env.gateway.configs).toEqual([{}])
      }).pipe(Effect.provide(env.services))
    }))

  it.effect("an end-to-end launch connects to its gateway for this launch only, over saved ones", () =>
    Effect.gen(function*() {
      const e2eUrl = "ws://127.0.0.1:18931/rpc?token=e2e-token-0000000001"
      const env = yield* makeEnv({
        demo: true,
        stored: { personalUrl: PERSONAL, workUrl: WORK },
        e2e: { gatewayUrl: e2eUrl, talk: true }
      })
      yield* Effect.gen(function*() {
        const settings = yield* GatewaySettings
        yield* flush
        expect((yield* settings.current).mode).toBe("live")
        expect((yield* env.gateway.configs).at(-1)).toEqual({ personalUrl: e2eUrl, workUrl: null })
        // Never saved: the next plain launch uses the saved gateways again.
        expect(yield* env.store.saves).toBe(0)
        expect(yield* env.store.stored).toEqual({ personalUrl: PERSONAL, workUrl: WORK })
      }).pipe(Effect.provide(env.services))
    }))

  it.effect("the demo flag does not override a saved gateway", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv({ demo: true, stored: { personalUrl: PERSONAL, workUrl: null } })
      yield* Effect.gen(function*() {
        const settings = yield* GatewaySettings
        yield* flush
        expect((yield* settings.current).mode).toBe("live")
        expect((yield* env.gateway.configs).at(-1)).toEqual({ personalUrl: PERSONAL, workUrl: null })
      }).pipe(Effect.provide(env.services))
    }))

  it.effect("launches unconfigured with nothing saved, then save -> live -> connected", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv()
      yield* Effect.gen(function*() {
        const settings = yield* GatewaySettings
        const session = yield* VoiceSession
        yield* flush

        expect((yield* settings.current).mode).toBe("unconfigured")
        expect(yield* session.mode).toBe("none")
        expect((yield* session.snapshot).agents).toEqual([])

        yield* settings.save({ personalUrl: PERSONAL, workUrl: null })
        yield* flush

        expect(yield* env.store.stored).toEqual({ personalUrl: PERSONAL, workUrl: null })
        expect((yield* env.gateway.configs).at(-1)).toEqual({ personalUrl: PERSONAL, workUrl: null })
        const live = yield* settings.current
        expect(live.mode).toBe("live")
        expect(live.status.personal._tag).toBe("Connecting")
        expect(live.status.work._tag).toBe("NotSet")
        expect(yield* session.mode).toBe("live")
        const connecting = yield* session.snapshot
        expect(connecting.phase).toBe("Offline")
        expect(connecting.caption).toBe("Connecting to your gateway…")

        yield* env.gateway.setStatus({ personal: { _tag: "Connected" }, work: { _tag: "NotSet" } })
        yield* flush
        expect((yield* settings.current).status.personal._tag).toBe("Connected")
        expect((yield* session.snapshot).phase).toBe("Idle")

        // A dropped connection shows the reason and a retry, and the session goes offline.
        yield* env.gateway.setStatus({
          personal: { _tag: "Failed", reason: "Connection dropped", attempt: 1 },
          work: { _tag: "NotSet" }
        })
        yield* flush
        const offline = yield* session.snapshot
        expect(offline.phase).toBe("Offline")
        expect(offline.caption).toBe("Gateway unreachable. Retrying connection…")

        yield* env.gateway.setStatus({ personal: { _tag: "Connected" }, work: { _tag: "NotSet" } })
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Idle")
      }).pipe(Effect.provide(env.services))
    }))

  it.effect("connects at launch to saved URLs and switches URLs without a restart", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv({ stored: { personalUrl: PERSONAL, workUrl: null } })
      yield* Effect.gen(function*() {
        const settings = yield* GatewaySettings
        yield* flush
        expect((yield* settings.current).mode).toBe("live")
        expect(yield* env.gateway.configs).toEqual([{ personalUrl: PERSONAL, workUrl: null }])

        yield* settings.save({ personalUrl: PERSONAL, workUrl: WORK })
        yield* flush
        expect((yield* env.gateway.configs).at(-1)).toEqual({ personalUrl: PERSONAL, workUrl: WORK })
        expect((yield* settings.current).status.work._tag).toBe("Connecting")
        expect(yield* env.store.stored).toEqual({ personalUrl: PERSONAL, workUrl: WORK })
      }).pipe(Effect.provide(env.services))
    }))

  it.effect("demo choice seeds the demo agents and disconnects; clear forgets saved URLs", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv({ stored: { personalUrl: PERSONAL, workUrl: WORK } })
      yield* Effect.gen(function*() {
        const settings = yield* GatewaySettings
        const session = yield* VoiceSession
        yield* flush

        yield* settings.useDemo
        yield* flush
        expect((yield* settings.current).mode).toBe("demo")
        expect((yield* env.gateway.configs).at(-1)).toEqual({})
        expect(yield* session.mode).toBe("demo")
        // Its seeded waiting agents show their banner at once.
        const demo = yield* session.snapshot
        expect(demo.phase).toBe("Waiting")
        expect(demo.agents.length).toBe(DEMO_AGENTS.length)
        // Demo keeps the saved URLs for the next launch.
        expect(yield* env.store.stored).toEqual({ personalUrl: PERSONAL, workUrl: WORK })

        // A gateway status change never knocks the demo session offline.
        yield* env.gateway.setConnected({ personalConnected: false, workConnected: false })
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Waiting")

        yield* settings.clear
        yield* flush
        expect((yield* settings.current).mode).toBe("unconfigured")
        expect(yield* env.store.stored).toEqual(EMPTY_GATEWAY_URLS)
        expect((yield* session.snapshot).agents).toEqual([])
      }).pipe(Effect.provide(env.services))
    }))

  it.effect("still connects for this session when the Keychain write fails, and says so", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv()
      yield* Effect.gen(function*() {
        const settings = yield* GatewaySettings
        yield* flush
        yield* env.store.failSaves(true)
        yield* settings.save({ personalUrl: null, workUrl: WORK })
        yield* flush
        const state = yield* settings.current
        expect(state.mode).toBe("live")
        expect(state.storageError).toContain("Couldn't save for next launch")
        expect((yield* env.gateway.configs).at(-1)).toEqual({ personalUrl: null, workUrl: WORK })
      }).pipe(Effect.provide(env.services))
    }))
})

describe("Gateway settings screen (Play)", () => {
  it.effect("shows at launch with nothing configured; demo choice dismisses it", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv()
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        yield* play.expect(Locator.testId("settings-screen")).toExist()
        yield* play.expect(Locator.testId("settings-first-run")).toExist()
        yield* play.expect(Locator.testId("settings-close")).toBeAbsent()
        yield* play.expect(Locator.testId("gateway-status-label-personal")).toHaveText("Not set")

        yield* play.fire(Locator.testId("settings-demo"), "press")
        yield* play.expect(Locator.testId("settings-screen")).toBeAbsent()
        yield* play.expect(Locator.testId("capsule-label")).toHaveText("All agents")
        yield* play.expect(Locator.testId("capsule-wait-badge")).toHaveText("2 waiting")

        // The gear reopens it, now dismissable.
        yield* play.fire(Locator.testId("settings-gear"), "press")
        yield* play.expect(Locator.testId("settings-screen")).toExist()
        yield* play.expect(Locator.testId("gateway-status-label-personal")).toHaveText("Not set")
        yield* play.fire(Locator.testId("settings-close"), "press")
        yield* play.expect(Locator.testId("settings-screen")).toBeAbsent()
      }).pipe(
        Effect.provide(underTestHost(env.services))
      )
    }))

  it.effect("validates a typed URL, masks the token, saves and goes live with per-gateway state", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv({ clipboard: `  ${WORK}\n` })
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        // Type an https URL: rejected with a reason, and Save doesn't connect.
        yield* play.fire(Locator.testId("gateway-masked-personal"), "press")
        yield* play.fire(Locator.testId("gateway-input-personal"), "input", {
          value: "https://personal-gateway.example/rpc?token=abc"
        })
        yield* play.expect(Locator.testId("gateway-error-personal")).toHaveText("Use wss:// instead of https://.")
        yield* play.fire(Locator.testId("settings-save"), "press")
        yield* play.expect(Locator.testId("settings-notice")).toHaveText("Fix the URL marked in red, then save again.")
        expect(yield* env.gateway.configs).toEqual([{}])

        // Fix it; once editing ends the field shows only the masked token.
        yield* play.fire(Locator.testId("gateway-input-personal"), "input", { value: PERSONAL })
        yield* play.expect(Locator.testId("gateway-error-personal")).toBeAbsent()
        yield* play.fire(Locator.testId("gateway-input-personal"), "blur")
        yield* play.expect(Locator.testId("gateway-masked-text-personal")).toHaveText(
          "wss://personal-gateway.example:8443/rpc?token=••••••0001"
        )

        // Paste the work URL from the clipboard.
        yield* play.fire(Locator.testId("gateway-paste-work"), "press")
        yield* play.expect(Locator.testId("gateway-masked-text-work")).toHaveText(
          "wss://work-gateway.example/rpc?token=••••••0002"
        )
        yield* play.expect(Locator.testId("gateway-unsaved-work")).toHaveText("Not saved yet.")

        yield* play.fire(Locator.testId("settings-save"), "press")
        yield* play.expect(Locator.testId("gateway-status-label-personal")).toHaveText("Connecting…")
        yield* play.expect(Locator.testId("gateway-status-label-work")).toHaveText("Connecting…")
        expect(yield* env.store.stored).toEqual({ personalUrl: PERSONAL, workUrl: WORK })
        expect((yield* env.gateway.configs).at(-1)).toEqual({ personalUrl: PERSONAL, workUrl: WORK })
        yield* play.expect(Locator.testId("settings-storage")).toHaveText("Saved for this session.")

        // Per-environment state: personal connects, work fails with its reason and retries.
        yield* env.gateway.setStatus({
          personal: { _tag: "Connected" },
          work: { _tag: "Failed", reason: "Expected HTTP 101 response but was '401 Unauthorized'", attempt: 2 }
        })
        yield* TestClock.adjust("1 millis")
        yield* play.expect(Locator.testId("gateway-status-label-personal")).toHaveText("Connected")
        yield* play.expect(Locator.testId("gateway-status-label-work")).toHaveText("Failed")
        yield* play.expect(Locator.testId("gateway-status-detail-work")).toHaveText(
          "Expected HTTP 101 response but was '401 Unauthorized'. Retrying (attempt 2)…"
        )

        yield* play.fire(Locator.testId("settings-close"), "press")
        yield* play.expect(Locator.testId("settings-screen")).toBeAbsent()
        yield* play.expect(Locator.testId("phase-raw")).toHaveText("Idle")

        // Losing both gateways shows the offline banner with the reason; tapping it opens settings.
        yield* env.gateway.setStatus({
          personal: { _tag: "Failed", reason: "Connection dropped", attempt: 1 },
          work: { _tag: "Failed", reason: "Connection dropped", attempt: 3 }
        })
        yield* TestClock.adjust("1 millis")
        yield* play.expect(Locator.testId("phase-raw")).toHaveText("Offline")
        yield* play.expect(Locator.testId("offline-banner-text")).toHaveText(
          "Personal gateway: Connection dropped. Retrying…"
        )
        yield* play.fire(Locator.testId("offline-banner"), "press")
        yield* play.expect(Locator.testId("settings-screen")).toExist()

        // Clear forgets both and returns to the first-run screen.
        yield* play.fire(Locator.testId("settings-clear"), "press")
        yield* play.expect(Locator.testId("settings-first-run")).toExist()
        expect(yield* env.store.stored).toEqual(EMPTY_GATEWAY_URLS)
      }).pipe(
        Effect.provide(underTestHost(env.services))
      )
    }))

  it.effect("opens from the macOS titlebar gear and the menu bar item", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv({ stored: { personalUrl: PERSONAL, workUrl: null } })
      yield* Effect.gen(function*() {
        const device = yield* TestDevice.TestDevice
        device.resize({ width: 900, height: 600 })
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        yield* play.expect(Locator.testId("app-root-mac")).toExist()
        yield* play.expect(Locator.testId("settings-screen")).toBeAbsent()

        yield* play.fire(Locator.testId("settings-gear"), "press")
        yield* play.expect(Locator.testId("settings-screen")).toExist()
        // The saved URL is shown masked, never in full.
        yield* play.expect(Locator.testId("gateway-masked-text-personal")).toHaveText(
          "wss://personal-gateway.example:8443/rpc?token=••••••0001"
        )
        yield* play.fire(Locator.testId("settings-close"), "press")
        yield* play.expect(Locator.testId("settings-screen")).toBeAbsent()

        yield* env.hotkey.emit(HotkeyEvent.OpenSettings)
        yield* TestClock.adjust("1 millis")
        yield* play.expect(Locator.testId("settings-screen")).toExist()
      }).pipe(
        Effect.provide(underTestHost(env.services))
      )
    }))
})
