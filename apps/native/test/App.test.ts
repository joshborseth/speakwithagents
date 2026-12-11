import { describe, expect, it } from "@effect/vitest"
import { TestDevice } from "@effect/ui-native/testing"
import { ActionReceipt, Agent, AgentId, PendingQuestion, personaById } from "@swa/protocol"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { Locator, Play, TestHost } from "effect/ui/testing"
import { ApplyGatewaySettings, DispatchVoiceAction, Home, ReadPasteboard } from "../src/App.ts"
import { VoiceSession } from "../src/machine/VoiceMachine.ts"
import { AudioBridge } from "../src/services/AudioBridge.ts"
import { FeedbackService } from "../src/services/FeedbackService.ts"
import { GatewayClient } from "../src/services/GatewayClient.ts"
import { GatewaySettings } from "../src/services/GatewaySettings.ts"
import { Pasteboard } from "../src/services/GatewaySettingsStore.ts"
import { GlobalHotkeyService } from "../src/services/GlobalHotkeyService.ts"
import { LiveActivityService } from "../src/services/LiveActivityService.ts"

const makeAppEnv = (mode: "demo" | "live" = "demo") =>
  Effect.gen(function*() {
    const audio = yield* AudioBridge.makeFake()
    const feedback = yield* FeedbackService.makeFake()
    const liveActivity = yield* LiveActivityService.makeFake()
    const hotkey = yield* GlobalHotkeyService.makeFake()
    const gateway = yield* GatewayClient.makeFake()
    const settings = yield* GatewaySettings.makeFake({ mode: mode === "demo" ? "demo" : "live" })
    const pasteboard = yield* Pasteboard.makeFake()

    const platform = Layer.mergeAll(
      audio.layer,
      feedback.layer,
      liveActivity.layer,
      hotkey.layer,
      gateway.layer,
      pasteboard.layer
    )

    const session = (mode === "demo" ? VoiceSession.layerDemo : VoiceSession.layerLive).pipe(
      Layer.provideMerge(platform)
    )

    const layer = Layer.mergeAll(
      TestHost.layer(),
      TestDevice.layer("ios"),
      Layer.mergeAll(DispatchVoiceAction.layer, ApplyGatewaySettings.layer, ReadPasteboard.layer).pipe(
        Layer.provideMerge(Layer.merge(session, settings.layer))
      )
    )

    return { audio, feedback, liveActivity, hotkey, gateway, layer }
  })

describe("Home App (iOS + macOS Play)", () => {
  it.effect("renders iOS capsule layout, opens agent switcher, and runs hold-to-talk + barge-in", () =>
    Effect.gen(function*() {
      const env = yield* makeAppEnv("demo")

      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        // iOS root & capsule
        yield* play.expect(Locator.testId("app-root-ios")).toExist()
        yield* play.expect(Locator.testId("living-tangle")).toExist()
        yield* play.expect(Locator.testId("capsule-label")).toHaveText("All agents")
        yield* play.expect(Locator.testId("capsule-wait-badge")).toHaveText("2 waiting")
        yield* play.expect(Locator.testId("talk-button-label")).toHaveText("Hold to talk")

        // Open capsule agent switcher popover and focus George
        yield* play.fire(Locator.testId("agent-capsule"), "press")
        yield* play.expect(Locator.testId("agent-switcher-popover")).toExist()
        yield* play.fire(Locator.testId("phone-agent-george"), "press")
        yield* play.expect(Locator.testId("agent-switcher-popover")).toBeAbsent()
        yield* play.expect(Locator.testId("capsule-label")).toHaveText("George · Work")

        // Hold to talk -> Listening -> Release -> Thinking -> AgentSpeaking
        yield* play.fire(Locator.testId("talk-button"), "pressIn")
        yield* play.expect(Locator.testId("phase-raw")).toHaveText("Listening")
        yield* play.expect(Locator.testId("talk-button-label")).toHaveText("Release to send")

        yield* play.fire(Locator.testId("talk-button"), "pressOut")
        yield* play.expect(Locator.testId("phase-raw")).toHaveText("Thinking")

        yield* TestClock.adjust("600 millis")
        yield* TestHost.settle
        yield* play.expect(Locator.testId("phase-raw")).toHaveText("AgentSpeaking")
        yield* play.expect(Locator.testId("talk-button-label")).toHaveText("Hold to interrupt")

        // Barge-in while George is speaking
        yield* play.fire(Locator.testId("talk-button"), "pressIn")
        yield* play.expect(Locator.testId("phase-raw")).toHaveText("Listening")
        expect((yield* env.audio.state).playbackStopped).toBe(1)
        expect((yield* env.feedback.cues).some((c) => c._tag === "BargeInSnap")).toBe(true)
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("opens iPhone transcript bottom sheet and expands Not spoken diff attachment", () =>
    Effect.gen(function*() {
      const env = yield* makeAppEnv("demo")

      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        yield* play.fire(Locator.testId("transcript-toggle"), "press")
        yield* play.expect(Locator.testId("phone-transcript-sheet")).toExist()

        const attToggle = Locator.testId("attachment-toggle-tx-3-att-0")
        const attBody = Locator.testId("attachment-body-tx-3-att-0")
        yield* play.expect(attToggle).toExist()
        yield* play.expect(attBody).toBeAbsent()

        yield* play.fire(attToggle, "press")
        yield* play.expect(attBody).toExist()

        yield* play.fire(Locator.testId("transcript-close"), "press")
        yield* play.expect(Locator.testId("phone-transcript-sheet")).toBeAbsent()
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("adapts to macOS sidebar + slide-over drawer + Option+Space hint on wide window", () =>
    Effect.gen(function*() {
      const env = yield* makeAppEnv("demo")

      yield* Effect.gen(function*() {
        const device = yield* TestDevice.TestDevice
        device.resize({ width: 900, height: 600 })

        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        yield* play.expect(Locator.testId("app-root-mac")).toExist()
        yield* play.expect(Locator.testId("mac-sidebar")).toExist()
        yield* play.expect(Locator.testId("mac-hotkey-hint")).toHaveText("⌥ Space")
        yield* play.expect(Locator.testId("agent-capsule")).toBeAbsent()

        // Focus Michael from macOS sidebar
        yield* play.fire(Locator.testId("mac-agent-michael"), "press")
        yield* play.expect(Locator.testId("speaker-name")).toHaveText("Michael")

        // Open macOS slide-over transcript drawer
        yield* play.fire(Locator.testId("transcript-toggle"), "press")
        yield* play.expect(Locator.testId("mac-transcript-drawer")).toExist()
        yield* play.expect(Locator.testId("phone-transcript-sheet")).toBeAbsent()
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("shows WaitingBanner, silent-tap More without mic, and 3-second ActionReceipt that auto-clears", () =>
    Effect.gen(function*() {
      const env = yield* makeAppEnv("demo")
      const georgePersona = personaById("george")!

      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        // Silent-tap "More" chip does NOT open mic
        yield* play.expect(Locator.testId("more-chip")).toExist()
        yield* play.fire(Locator.testId("more-chip"), "press")
        yield* play.expect(Locator.testId("phase-raw")).toHaveText("Idle")
        expect((yield* env.audio.state).captureStarted).toBe(0)
        expect((yield* env.gateway.calls).some((c) => c._tag === "RequestMore")).toBe(true)

        // Emit AgentWaiting -> WaitingBanner appears + work waitingChime + LiveActivity sync
        yield* env.gateway.emitEvent({
          _tag: "AgentWaiting",
          agent: new Agent({
            id: AgentId.make("agent-george"),
            projectId: "proj-auth",
            projectName: "Core Auth",
            title: "Auth refactor",
            environment: "work",
            persona: georgePersona,
            status: "waiting",
            pending: new PendingQuestion({
              requestId: "req-g",
              kind: "approval",
              summary: "Approve staging migration?",
              options: ["Approve", "Decline"]
            }),
            hasMoreDetail: true,
            updatedAtMs: 1730000500000
          }),
          chime: "work",
          spokenPrompt: "George has a question on Auth refactor."
        })
        yield* TestClock.adjust("1 millis")
        yield* TestHost.settle

        yield* play.expect(Locator.testId("waiting-banner")).toExist()
        yield* play.expect(Locator.testId("waiting-banner-title")).toHaveText(
          "George has a question"
        )
        expect(
          (yield* env.feedback.cues).some(
            (c) => c._tag === "WaitingChime" && c.environment === "work"
          )
        ).toBe(true)

        // Emit zero-confirmation ActionExecuted -> 3-second receipt appears and auto-clears
        yield* env.gateway.emitEvent({
          _tag: "ActionExecuted",
          receipt: new ActionReceipt({
            id: "rcpt-ui-1",
            kind: "approved",
            summary: "Approved migration",
            heardText: "approve it",
            agentId: AgentId.make("agent-george"),
            agentName: "George",
            environment: "work",
            timestampMs: 1730000550000
          })
        })
        yield* TestClock.adjust("1 millis")
        yield* TestHost.settle

        yield* play.expect(Locator.testId("action-receipt")).toExist()
        yield* play.expect(Locator.testId("action-receipt-summary")).toHaveText(
          "Approved migration · George"
        )

        yield* TestClock.adjust("3100 millis")
        yield* TestHost.settle
        yield* play.expect(Locator.testId("action-receipt")).toBeAbsent()
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("answers from the waiting banner without speaking: Approve sends RespondPending", () =>
    Effect.gen(function*() {
      const env = yield* makeAppEnv("live")
      const georgePersona = personaById("george")!
      const waiting = (requestId: string) =>
        new Agent({
          id: AgentId.make("agent-george"),
          projectId: "proj-auth",
          projectName: "Core Auth",
          title: "Auth refactor",
          environment: "work",
          persona: georgePersona,
          status: "waiting",
          pending: new PendingQuestion({ requestId, kind: "approval", summary: "Approve?", options: [] }),
          hasMoreDetail: false,
          updatedAtMs: 1
        })

      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        // The gateway's placeholder (no request to answer yet) shows no chips.
        yield* env.gateway.emitEvent({ _tag: "AgentWaiting", agent: waiting("pending"), chime: "work", spokenPrompt: "George." })
        yield* TestClock.adjust("1 millis")
        yield* TestHost.settle
        yield* play.expect(Locator.testId("waiting-banner")).toExist()
        yield* play.expect(Locator.testId("waiting-banner-choices")).toBeAbsent()

        yield* env.gateway.emitEvent({ _tag: "AgentWaiting", agent: waiting("req-42"), chime: "work", spokenPrompt: "George." })
        yield* TestClock.adjust("1 millis")
        yield* TestHost.settle
        yield* play.expect(Locator.testId("waiting-banner-decline")).toExist()
        yield* play.fire(Locator.testId("waiting-banner-accept"), "press")
        yield* TestClock.adjust("1 millis")
        yield* TestHost.settle

        const responded = (yield* env.gateway.calls).filter((c) => c._tag === "RespondPending")
        expect(responded).toHaveLength(1)
        expect(responded[0]).toMatchObject({ requestId: "req-42", decision: "accept", answer: null })
        expect((yield* env.audio.state).captureStarted).toBe(0)
        yield* play.expect(Locator.testId("waiting-banner")).toBeAbsent()
      }).pipe(Effect.provide(env.layer))
    }))
})
