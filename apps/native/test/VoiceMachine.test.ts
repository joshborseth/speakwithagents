import { describe, expect, it } from "@effect/vitest"
import { AgentId, HOST_PERSONA } from "@swa/protocol"
import { type Duration, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { DEMO_AGENTS, statusWord, VoiceEvent, VoiceSession } from "../src/machine/VoiceMachine.ts"
import { AudioBridge } from "../src/services/AudioBridge.ts"
import { FeedbackService } from "../src/services/FeedbackService.ts"
import { GatewayClient } from "../src/services/GatewayClient.ts"
import { GlobalHotkeyService } from "../src/services/GlobalHotkeyService.ts"
import { LiveActivityService } from "../src/services/LiveActivityService.ts"

const flush = Effect.gen(function*() {
  for (let i = 0; i < 4; i++) {
    yield* Effect.yieldNow
    yield* TestClock.adjust("1 millis")
    yield* Effect.yieldNow
  }
})

const advance = (duration: Duration.Input) => Effect.andThen(TestClock.adjust(duration), flush)

const makeTestHarness = (mode: "live" | "demo") =>
  Effect.gen(function*() {
    const audio = yield* AudioBridge.makeFake()
    const feedback = yield* FeedbackService.makeFake()
    const liveActivity = yield* LiveActivityService.makeFake()
    const hotkey = yield* GlobalHotkeyService.makeFake()
    const gateway = yield* GatewayClient.makeFake()
    const deps = Layer.mergeAll(audio.layer, feedback.layer, liveActivity.layer, hotkey.layer, gateway.layer)
    const sessionLayer = (mode === "demo" ? VoiceSession.layerDemo : VoiceSession.layerLive).pipe(Layer.provide(deps))
    return { audio, feedback, liveActivity, hotkey, gateway, sessionLayer }
  })

describe("VoiceMachine demo", () => {
  it.effect("runs its showcase by itself, never touching the microphone or a gateway", () =>
    Effect.gen(function*() {
      const h = yield* makeTestHarness("demo")
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        const initial = yield* session.snapshot
        expect(initial.phase).toBe("Listening")
        expect(initial.connected).toBe(true)
        expect(initial.agents.length).toBe(DEMO_AGENTS.length)
        expect(initial.agents.every((a) => a.task !== undefined && a.activity !== undefined)).toBe(true)
        expect(initial.needsYouAgentId).toBe(AgentId.make("agent-puck"))

        // The user asks the orchestrator for a roll-call...
        yield* advance("2 seconds")
        let snap = yield* session.snapshot
        expect(snap.phase).toBe("Thinking")
        expect(snap.caption).toBe("“Nova, how is everyone doing?”")
        expect(snap.transcript.at(-1)?.speaker).toBe("you")

        // ...and hears it.
        yield* advance("600 millis")
        snap = yield* session.snapshot
        expect(snap.phase).toBe("HostSpeaking")
        expect(snap.activeSpeaker.name).toBe(HOST_PERSONA.name)
        expect(snap.caption).toMatch(/^Six agents\./)
        yield* advance("3 seconds")
        expect((yield* session.snapshot).phase).toBe("Listening")

        // An agent announces it finished, after a soft cue.
        yield* advance("2 seconds")
        snap = yield* session.snapshot
        expect(snap.phase).toBe("AgentSpeaking")
        expect(snap.activeSpeaker.name).toBe("Heart")
        expect((yield* h.feedback.cues).map((c) => c._tag)).toEqual(["ActionConfirmTick"])

        // An agent asks for approval: the waiting chime covers the cue.
        yield* advance("5 seconds")
        snap = yield* session.snapshot
        expect(snap.activeSpeaker.name).toBe("George")
        expect((yield* h.feedback.cues).map((c) => c._tag)).toEqual(["ActionConfirmTick", "WaitingChime"])

        const audio = yield* h.audio.state
        expect(audio.captureStarted).toBe(0)
        expect(audio.playedChunks).toEqual([])
        expect(yield* h.gateway.calls).toEqual([])
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a tap mutes the demo, which pauses the loop until unmuted", () =>
    Effect.gen(function*() {
      const h = yield* makeTestHarness("demo")
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Muted")
        yield* advance("30 seconds")
        const muted = yield* session.snapshot
        expect(muted.phase).toBe("Muted")
        expect(muted.transcript.filter((t) => t.speaker === "you")).toHaveLength(1)
        expect((yield* h.feedback.cues).map((c) => c._tag)).toEqual(["BargeInSnap"])

        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")
        yield* advance("2 seconds")
        expect((yield* session.snapshot).phase).toBe("Thinking")
        expect((yield* h.audio.state).captureStarted).toBe(0)
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

describe("VoiceMachine side effects", () => {
  it.effect("the Live Activity and the menu bar follow the phase", () =>
    Effect.gen(function*() {
      const h = yield* makeTestHarness("live")
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        expect((yield* h.liveActivity.updates).at(-1)?.phase).toBe("Listening")
        expect((yield* h.hotkey.menuBarUpdates).at(-1)).toMatchObject({ status: "Listening", handsFree: true })
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        expect((yield* h.liveActivity.updates).at(-1)?.phase).toBe("Muted")
        expect((yield* h.hotkey.menuBarUpdates).at(-1)).toMatchObject({ status: "Muted", handsFree: false })
        expect(statusWord("AgentSpeaking")).toBe("Speaking")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("switching to demo stops the microphone; back to live starts it", () =>
    Effect.gen(function*() {
      const h = yield* makeTestHarness("live")
      yield* h.gateway.setConnected({ personalConnected: true, workConnected: false })
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        expect((yield* h.audio.state).captureStarted).toBe(1)
        yield* session.reset("demo")
        yield* flush
        expect(yield* session.mode).toBe("demo")
        expect((yield* h.audio.state).captureStopped).toBe(1)
        yield* session.reset("live")
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")
        expect((yield* h.audio.state).captureStarted).toBe(2)
        // A reset while live keeps the running microphone instead of restarting it.
        yield* session.reset("live")
        yield* flush
        expect((yield* h.audio.state).captureStarted).toBe(2)
        expect((yield* h.audio.state).captureStopped).toBe(1)
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})
