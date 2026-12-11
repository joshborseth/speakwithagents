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

    // TestHost beneath the services, so `settle` waits for their fibers too.
    const layer = Layer.mergeAll(DispatchVoiceAction.layer, ApplyGatewaySettings.layer, ReadPasteboard.layer).pipe(
      Layer.provideMerge(Layer.merge(session, settings.layer)),
      Layer.provideMerge(Layer.merge(TestHost.layer(), TestDevice.layer("ios")))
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

        // The demo's waiting agents show their banner from launch.
        yield* play.expect(Locator.testId("phase-raw")).toHaveText("Waiting")
        yield* play.expect(Locator.testId("waiting-banner-title")).toHaveText("George needs your approval")
        // George's demo request is an approval: Approve / Decline, not his options.
        yield* play.expect(Locator.testId("waiting-banner-accept")).toHaveText("Approve")
        yield* play.expect(Locator.testId("waiting-banner-decline")).toHaveText("Decline")
        yield* play.expect(Locator.testId("waiting-banner-option-0")).toBeAbsent()
        // The idle hint does not sit under the banner.
        yield* play.expect(Locator.testId("live-caption")).toHaveText("Tap the banner above to hear George.")

        // Silent-tap "More" chip does NOT open mic, and in demo answers without a gateway.
        yield* play.expect(Locator.testId("more-chip")).toExist()
        yield* play.fire(Locator.testId("more-chip"), "press")
        yield* play.expect(Locator.testId("phase-raw")).toHaveText("Waiting")
        yield* play.expect(Locator.testId("live-caption")).toHaveText(
          "Tokens are now signed payloads instead of random hex. Existing sessions migrate on first request, so nobody is logged out. Staging hasn't run yet."
        )
        expect((yield* env.audio.state).captureStarted).toBe(0)
        expect((yield* env.gateway.calls).some((c) => c._tag === "RequestMore")).toBe(false)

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
          "George needs your approval"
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
          updatedAtMs: 1,
          // Heard with the answer: the banner must not come back for it.
          unheardSummary: "George wants to run the migration."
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

        yield* env.gateway.setRespondResult(
          new ActionReceipt({
            id: "rcpt-42",
            kind: "approved",
            summary: "Approved · Auth refactor",
            heardText: "Approve",
            agentId: AgentId.make("agent-george"),
            agentName: "George",
            environment: "work",
            timestampMs: 2
          })
        )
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
        yield* play.expect(Locator.testId("action-receipt-summary")).toHaveText("Approved · Auth refactor · George")
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("a banner answer that fails puts the question back, with its chips and the reason", () =>
    Effect.gen(function*() {
      const env = yield* makeAppEnv("live")
      const georgePersona = personaById("george")!
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle
        yield* env.gateway.setRespondResult("Gateway unavailable: T3 is restarting")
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
            pending: new PendingQuestion({ requestId: "req-7", kind: "approval", summary: "Approve?", options: [] }),
            hasMoreDetail: false,
            updatedAtMs: 1,
            unheardSummary: "George wants to run the migration."
          }),
          chime: "work",
          spokenPrompt: "George."
        })
        yield* TestClock.adjust("1 millis")
        yield* TestHost.settle
        yield* play.fire(Locator.testId("waiting-banner-accept"), "press")
        yield* TestClock.adjust("1 millis")
        yield* TestHost.settle
        expect((yield* env.gateway.calls).filter((c) => c._tag === "RespondPending")).toHaveLength(1)
        yield* play.expect(Locator.testId("phase-raw")).toHaveText("Waiting")
        yield* play.expect(Locator.testId("waiting-banner-accept")).toExist()
        yield* play.expect(Locator.testId("live-caption")).toHaveText(
          "Couldn't answer George: Gateway unavailable: T3 is restarting"
        )
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("an unheard reply shows its summary in the banner, which goes when it is resolved elsewhere", () =>
    Effect.gen(function*() {
      const env = yield* makeAppEnv("live")
      const georgePersona = personaById("george")!
      const idle = new Agent({
        id: AgentId.make("agent-george"),
        projectId: "proj-auth",
        projectName: "Core Auth",
        title: "Auth refactor",
        environment: "work",
        persona: georgePersona,
        status: "idle",
        pending: null,
        hasMoreDetail: false,
        updatedAtMs: 1
      })
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle
        yield* env.gateway.emitEvent({ _tag: "AgentsSnapshot", environment: "work", agents: [idle] })
        yield* env.gateway.emitEvent({
          _tag: "AgentUpdated",
          agent: new Agent({ ...idle, unheardSummary: "George finished the auth refactor; staging is next." }),
          reason: "run_settled"
        })
        yield* TestClock.adjust("1 millis")
        yield* TestHost.settle
        yield* play.expect(Locator.testId("waiting-banner-title")).toHaveText("George has an update")
        yield* play.expect(Locator.testId("waiting-banner-summary")).toHaveText(
          "George finished the auth refactor; staging is next."
        )
        yield* play.expect(Locator.testId("waiting-banner-choices")).toBeAbsent()

        yield* env.gateway.emitEvent({ _tag: "AgentUpdated", agent: idle })
        yield* TestClock.adjust("1 millis")
        yield* TestHost.settle
        yield* play.expect(Locator.testId("waiting-banner")).toBeAbsent()
      }).pipe(Effect.provide(env.layer))
    }))
})

/** Every `glass` element under `node`. */
const glassElements = (node: TestHost.TestNode): ReadonlyArray<TestHost.TestElement> =>
  node._tag === "Text"
    ? []
    : [...(node.tag === "glass" ? [node] : []), ...node.children.flatMap(glassElements)]

describe("glass surfaces", () => {
  // The first CI launch drew the dock and the capsule as empty pills: children
  // of a native Glass are clipped to its unclamped cornerRadius. Glass is now
  // only ever a childless backdrop behind a surface that clips it.
  it.effect("every Glass is a childless backdrop, first under a surface that clips it", () =>
    Effect.gen(function*() {
      const env = yield* makeAppEnv("demo")
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle
        const seen = new Set<string>()
        const check = () => {
          const glass = glassElements(play.root.container)
          for (const element of glass) {
            const surface = element.parent!
            seen.add(String(surface.props.testID ?? surface.parent?.props.testID ?? "?"))
            expect(element.children).toEqual([])
            expect(element.props).toMatchObject({
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              pointerEvents: "none",
              cornerRadius: 0
            })
            expect(surface.children[0]).toBe(element)
            expect(surface.props.overflow).toBe("hidden")
          }
          return glass.length
        }
        expect(check()).toBeGreaterThanOrEqual(2)
        yield* play.fire(Locator.testId("agent-capsule"), "press")
        yield* TestHost.settle
        check()
        yield* play.fire(Locator.testId("agent-capsule"), "press")
        yield* play.fire(Locator.testId("transcript-toggle"), "press")
        yield* TestHost.settle
        check()
        expect([...seen]).toEqual(expect.arrayContaining(["control-dock", "agent-capsule", "agent-switcher-popover"]))
      }).pipe(Effect.provide(env.layer), Effect.scoped)
    }))

  it.effect("banner chips follow the pending kind: approval, question with options, free-form question", () =>
    Effect.gen(function*() {
      const env = yield* makeAppEnv("live")
      const puckPersona = personaById("puck")!
      const asking = (requestId: string, kind: "approval" | "user_input", options: ReadonlyArray<string>) =>
        new Agent({
          id: AgentId.make("agent-puck"),
          projectId: "proj-home",
          projectName: "Home",
          title: "Dashboard tiles",
          environment: "personal",
          persona: puckPersona,
          status: "waiting",
          pending: new PendingQuestion({ requestId, kind, summary: "Which layout?", options: [...options] }),
          hasMoreDetail: false,
          updatedAtMs: 1
        })

      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle
        const show = (agent: Agent) =>
          Effect.gen(function*() {
            yield* env.gateway.emitEvent({ _tag: "AgentWaiting", agent, chime: "personal", spokenPrompt: "Puck." })
            yield* TestClock.adjust("1 millis")
            yield* TestHost.settle
          })

        // A question with options: its options, never Approve / Decline.
        yield* show(asking("req-1", "user_input", ["Compact", "5-day strip"]))
        yield* play.expect(Locator.testId("waiting-banner-title")).toHaveText("Puck has a question")
        yield* play.expect(Locator.testId("waiting-banner-option-0")).toHaveText("Compact")
        yield* play.expect(Locator.testId("waiting-banner-option-1")).toHaveText("5-day strip")
        yield* play.expect(Locator.testId("waiting-banner-accept")).toBeAbsent()
        yield* play.expect(Locator.testId("waiting-banner-decline")).toBeAbsent()

        // A free-form question: no chips; tap to listen and hold to talk remain.
        yield* show(asking("req-2", "user_input", []))
        yield* play.expect(Locator.testId("waiting-banner-title")).toHaveText("Puck has a question")
        yield* play.expect(Locator.testId("waiting-banner-choices")).toBeAbsent()
        yield* play.expect(Locator.testId("waiting-banner")).toExist()
        yield* play.expect(Locator.testId("talk-button")).toExist()

        // An approval: Approve / Decline, whatever options came with it.
        yield* show(asking("req-3", "approval", ["Approve", "Review diff"]))
        yield* play.expect(Locator.testId("waiting-banner-title")).toHaveText("Puck needs your approval")
        yield* play.expect(Locator.testId("waiting-banner-accept")).toHaveText("Approve")
        yield* play.expect(Locator.testId("waiting-banner-decline")).toHaveText("Decline")
        yield* play.expect(Locator.testId("waiting-banner-option-0")).toBeAbsent()
      }).pipe(Effect.provide(env.layer))
    }))
})
