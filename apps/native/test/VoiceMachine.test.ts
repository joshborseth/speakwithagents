import { describe, expect, it } from "@effect/vitest"
import {
  ActionReceipt,
  Agent,
  AgentId,
  HOST_MOVEMENT,
  HOST_PERSONA,
  PendingQuestion,
  personaById
} from "@swa/protocol"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { DEMO_AGENTS, VoiceEvent, VoiceSession } from "../src/machine/VoiceMachine.ts"
import { AudioBridge } from "../src/services/AudioBridge.ts"
import { FeedbackService } from "../src/services/FeedbackService.ts"
import { GatewayClient } from "../src/services/GatewayClient.ts"
import { GlobalHotkeyService, HotkeyEvent } from "../src/services/GlobalHotkeyService.ts"
import { LiveActivityService } from "../src/services/LiveActivityService.ts"

const flush = Effect.gen(function*() {
  yield* Effect.yieldNow
  yield* TestClock.adjust("1 millis")
  yield* Effect.yieldNow
})

const makeTestHarness = (mode: "live" | "demo") =>
  Effect.gen(function*() {
    const audio = yield* AudioBridge.makeFake()
    const feedback = yield* FeedbackService.makeFake()
    const liveActivity = yield* LiveActivityService.makeFake()
    const hotkey = yield* GlobalHotkeyService.makeFake()
    const gateway = yield* GatewayClient.makeFake()

    const deps = Layer.mergeAll(
      audio.layer,
      feedback.layer,
      liveActivity.layer,
      hotkey.layer,
      gateway.layer
    )

    const sessionLayer = (mode === "demo" ? VoiceSession.layerDemo : VoiceSession.layerLive).pipe(
      Layer.provide(deps)
    )

    return { audio, feedback, liveActivity, hotkey, gateway, sessionLayer }
  })

describe("VoiceMachine", () => {
  it.effect("hold-to-talk -> Listening (pressToTalkTick) -> release -> Thinking (thinkingPulse) -> Speaking -> back to the waiting banner", () =>
    Effect.gen(function*() {
      const h = yield* makeTestHarness("demo")

      yield* Effect.gen(function*() {
        const session = yield* VoiceSession

        // The demo seeds agents that are waiting: their banner shows from the start.
        const initial = yield* session.snapshot
        expect(initial.phase).toBe("Waiting")
        expect(initial.waitingBannerAgentId).toBe(AgentId.make("agent-george"))
        expect(initial.agents.length).toBe(DEMO_AGENTS.length)

        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")
        expect((yield* h.audio.state).captureStarted).toBe(1)
        expect((yield* h.feedback.cues).map((c) => c._tag)).toEqual(["PressToTalkTick"])

        yield* session.send(VoiceEvent.ReleasedTalk)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Thinking")
        expect((yield* h.audio.state).captureStopped).toBe(1)
        expect((yield* h.feedback.cues).map((c) => c._tag)).toEqual([
          "PressToTalkTick",
          "ThinkingPulse"
        ])

        // Demo thinking task completes after 600ms -> AgentSpeaking
        yield* TestClock.adjust("600 millis")
        yield* flush
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")

        // Demo playback completes after 1500ms. George is still waiting in
        // the demo, so his banner comes back instead of Idle.
        yield* TestClock.adjust("1500 millis")
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Waiting")
        expect((yield* session.snapshot).waitingBannerAgentId).toBe(AgentId.make("agent-george"))
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("barge-in while HostSpeaking or AgentSpeaking immediately stops playback and triggers bargeInSnap", () =>
    Effect.gen(function*() {
      const h = yield* makeTestHarness("live")
      const george = personaById("george")!

      yield* Effect.gen(function*() {
        const session = yield* VoiceSession

        yield* session.send(
          VoiceEvent.GatewayEventReceived({
            event: {
              _tag: "UtteranceStarted",
              utteranceId: "utt-host-1",
              speaker: "host",
              agentId: null,
              agentName: HOST_PERSONA.name,
              threadTitle: "Update ready",
              environment: "work",
              colorHex: HOST_PERSONA.colorHex,
              accentHex: HOST_PERSONA.accentHex,
              movement: HOST_MOVEMENT,
              text: "George finished the auth refactor.",
              canExpandMore: false,
              attachments: []
            }
          })
        )
        yield* flush
        expect((yield* session.snapshot).phase).toBe("HostSpeaking")

        // Barge-in during HostSpeaking
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")
        expect((yield* h.audio.state).playbackStopped).toBe(1)
        expect((yield* h.feedback.cues).map((c) => c._tag)).toContain("BargeInSnap")

        // Now start AgentSpeaking and barge-in again
        yield* session.send(VoiceEvent.ReleasedTalk)
        yield* flush
        yield* session.send(
          VoiceEvent.GatewayEventReceived({
            event: {
              _tag: "UtteranceStarted",
              utteranceId: "utt-george-1",
              speaker: "agent",
              agentId: AgentId.make("agent-george"),
              agentName: george.name,
              threadTitle: "Auth refactor",
              environment: "work",
              colorHex: george.colorHex,
              accentHex: george.accentHex,
              movement: george.movement,
              text: "All forty-two tests pass.",
              canExpandMore: true,
              attachments: []
            }
          })
        )
        yield* flush
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")

        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Listening")
        expect(snap.bargeInCount).toBe(2)
        expect((yield* h.audio.state).playbackStopped).toBe(2)

        const bargeCues = (yield* h.feedback.cues).filter((c) => c._tag === "BargeInSnap")
        expect(bargeCues.length).toBe(2)

        const interruptCalls = (yield* h.gateway.calls).filter((c) => c._tag === "Interrupt")
        expect(interruptCalls.length).toBe(2)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("triggers distinct waitingChime(personal) vs waitingChime(work) and syncs LiveActivityService", () =>
    Effect.gen(function*() {
      const h = yield* makeTestHarness("live")
      const puckPersona = personaById("puck")!
      const georgePersona = personaById("george")!

      yield* Effect.gen(function*() {
        const session = yield* VoiceSession

        const puckAgent = new Agent({
          id: AgentId.make("agent-puck"),
          projectId: "proj-home",
          projectName: "Home Dashboard",
          title: "Home dashboard tiles",
          environment: "personal",
          persona: puckPersona,
          status: "waiting",
          pending: new PendingQuestion({
            requestId: "req-puck",
            kind: "user_input",
            summary: "Keep weather compact?",
            options: ["Compact", "5-day"]
          }),
          hasMoreDetail: true,
          updatedAtMs: 1730000100000
        })

        const georgeAgent = new Agent({
          id: AgentId.make("agent-george"),
          projectId: "proj-auth",
          projectName: "Core Auth",
          title: "Auth refactor",
          environment: "work",
          persona: georgePersona,
          status: "waiting",
          pending: new PendingQuestion({
            requestId: "req-george",
            kind: "approval",
            summary: "Approve migration?",
            options: ["Approve", "Decline"]
          }),
          hasMoreDetail: true,
          updatedAtMs: 1730000200000
        })

        yield* h.gateway.emitEvent({
          _tag: "AgentWaiting",
          agent: puckAgent,
          chime: "personal",
          spokenPrompt: "Puck has a question on Home dashboard tiles."
        })
        yield* flush

        yield* h.gateway.emitEvent({
          _tag: "AgentWaiting",
          agent: georgeAgent,
          chime: "work",
          spokenPrompt: "George has a question on Auth refactor."
        })
        yield* flush

        const chimes = (yield* h.feedback.cues).filter((c) => c._tag === "WaitingChime")
        expect(chimes).toEqual([
          { _tag: "WaitingChime", environment: "personal" },
          { _tag: "WaitingChime", environment: "work" }
        ])

        const updates = yield* h.liveActivity.updates
        expect(updates.length).toBeGreaterThanOrEqual(2)
        const latest = updates[updates.length - 1]!
        expect(latest.phase).toBe("Waiting")
        expect(latest.speakerName).toBe("George")
        expect(latest.threadTitle).toBe("Auth refactor")
        expect(latest.environment).toBe("work")
        expect(latest.waitingCount).toBe(2)
        expect(latest.waitingAgentName).toBe("George")

        const menuUpdates = yield* h.hotkey.menuBarUpdates
        expect(menuUpdates[menuUpdates.length - 1]?.waitingCount).toBe(2)

        expect((yield* session.snapshot).phase).toBe("Waiting")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("in demo, silent-tap More answers by itself: no microphone, no gateway call", () =>
    Effect.gen(function*() {
      const h = yield* makeTestHarness("demo")

      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        const beforeTranscript = (yield* session.snapshot).transcript.length

        yield* session.send(
          VoiceEvent.RequestedMore({ agentId: AgentId.make("agent-george") })
        )
        yield* flush

        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Waiting")
        expect((yield* h.audio.state).captureStarted).toBe(0)
        expect(snap.transcript.length).toBe(beforeTranscript + 1)
        expect(snap.caption).toContain("signed payloads")

        // The app's demo has no gateway: a call would only fail with "No gateway connected".
        expect((yield* h.gateway.calls).filter((c) => c._tag === "RequestMore")).toEqual([])
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("live, silent-tap More sends RequestMore without opening the microphone", () =>
    Effect.gen(function*() {
      const h = yield* makeTestHarness("live")
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.RequestedMore({ agentId: AgentId.make("agent-george") }))
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Idle")
        expect((yield* h.audio.state).captureStarted).toBe(0)
        expect((yield* h.gateway.calls).filter((c) => c._tag === "RequestMore")).toEqual([
          { _tag: "RequestMore", agentId: AgentId.make("agent-george") }
        ])
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("3-second ActionReceipt displays on ActionExecuted and auto-clears after 3 seconds", () =>
    Effect.gen(function*() {
      const h = yield* makeTestHarness("live")

      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        const receipt = new ActionReceipt({
          id: "rcpt-1",
          kind: "approved",
          summary: "Approved migration",
          heardText: "yes, go ahead",
          agentId: AgentId.make("agent-george"),
          agentName: "George",
          environment: "work",
          timestampMs: 1730000400000
        })

        yield* session.send(
          VoiceEvent.GatewayEventReceived({
            event: { _tag: "ActionExecuted", receipt }
          })
        )
        yield* flush

        expect((yield* session.snapshot).activeReceipt?.id).toBe("rcpt-1")
        expect((yield* h.feedback.cues).map((c) => c._tag)).toContain("ActionConfirmTick")

        // Still visible at 2.5 seconds
        yield* TestClock.adjust("2500 millis")
        yield* flush
        expect((yield* session.snapshot).activeReceipt?.id).toBe("rcpt-1")

        // Auto-cleared once 3 seconds elapse
        yield* TestClock.adjust("600 millis")
        yield* flush
        expect((yield* session.snapshot).activeReceipt).toBeNull()
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("macOS global hotkey events drive talk lifecycle and hands-free mode", () =>
    Effect.gen(function*() {
      const h = yield* makeTestHarness("live")

      yield* Effect.gen(function*() {
        const session = yield* VoiceSession

        yield* h.hotkey.emit(HotkeyEvent.TalkDown)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")

        yield* h.hotkey.emit(HotkeyEvent.TalkUp)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Thinking")

        yield* h.hotkey.emit(HotkeyEvent.SetHandsFree(null))
        yield* flush
        expect((yield* session.snapshot).phase).toBe("HandsFree")

        yield* h.hotkey.emit(HotkeyEvent.SetHandsFree(null))
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Idle")
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})
