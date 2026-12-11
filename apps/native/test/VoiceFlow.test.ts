import { describe, expect, it } from "@effect/vitest"
import {
  ActionReceipt,
  Agent,
  AgentId,
  AudioChunk,
  type GatewayEvent,
  PendingQuestion,
  personaById,
  SttResult
} from "@swa/protocol"
import { Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { VoiceEvent, VoiceSession } from "../src/machine/VoiceMachine.ts"
import { AudioBridge } from "../src/services/AudioBridge.ts"
import { FeedbackService } from "../src/services/FeedbackService.ts"
import { GatewayClient } from "../src/services/GatewayClient.ts"
import { GlobalHotkeyService, HotkeyEvent } from "../src/services/GlobalHotkeyService.ts"
import { LiveActivityService } from "../src/services/LiveActivityService.ts"
import { NativeCallError } from "../src/services/NativeModule.ts"

const flush = Effect.gen(function*() {
  yield* Effect.yieldNow
  yield* TestClock.adjust("1 millis")
  yield* Effect.yieldNow
  yield* Effect.yieldNow
})

const harness = Effect.gen(function*() {
  const audio = yield* AudioBridge.makeFake()
  const feedback = yield* FeedbackService.makeFake()
  const liveActivity = yield* LiveActivityService.makeFake()
  const hotkey = yield* GlobalHotkeyService.makeFake()
  const gateway = yield* GatewayClient.makeFake()
  const sessionLayer = VoiceSession.layerLive.pipe(
    Layer.provide(Layer.mergeAll(audio.layer, feedback.layer, liveActivity.layer, hotkey.layer, gateway.layer))
  )
  return { audio, feedback, liveActivity, hotkey, gateway, sessionLayer }
})

/** One microphone callback: 20 ms of 16 kHz PCM16 at a fixed amplitude. */
const micChunk = (seq: number, amplitude = 0, final = false) => {
  const samples = final ? 0 : 320
  const pcm16 = new Uint8Array(samples * 2)
  for (let i = 0; i < samples; i++) {
    const v = (i % 2 === 0 ? amplitude : -amplitude) & 0xffff
    pcm16[2 * i] = v & 0xff
    pcm16[2 * i + 1] = v >> 8
  }
  return new AudioChunk({ seq, pcm16, sampleRate: 16_000, final })
}

/** `ms` of 24 kHz PCM16 playback audio. */
const playbackChunk = (seq: number, ms: number) =>
  new AudioChunk({ seq, pcm16: new Uint8Array(Math.round(24 * ms) * 2), sampleRate: 24_000, final: false })

const george = personaById("george")!
const GEORGE = AgentId.make("agent-george")

const utteranceStarted = (utteranceId: string): GatewayEvent => ({
  _tag: "UtteranceStarted",
  utteranceId,
  speaker: "agent",
  agentId: GEORGE,
  agentName: george.name,
  threadTitle: "Auth refactor",
  environment: "work",
  colorHex: george.colorHex,
  accentHex: george.accentHex,
  movement: george.movement,
  text: "The migration is ready.",
  canExpandMore: false,
  attachments: []
})

const waitingGeorge = (pending: PendingQuestion | null) =>
  new Agent({
    id: GEORGE,
    projectId: "proj-auth",
    projectName: "Core Auth",
    title: "Auth refactor",
    environment: "work",
    persona: george,
    status: "waiting",
    pending,
    hasMoreDetail: false,
    updatedAtMs: 1
  })

const approval = new PendingQuestion({
  requestId: "req-george-7",
  kind: "approval",
  summary: "Approve the migration?",
  options: []
})

describe("voice path (live gateway)", () => {
  it.effect("push-to-talk opens a mic session, batches audio in order, and closes after the final chunk", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")

        const opened = (yield* h.gateway.calls).filter((c) => c._tag === "OpenMic")
        expect(opened).toHaveLength(1)
        const sessionId = opened[0]!._tag === "OpenMic" ? opened[0]!.sessionId : null

        // 30 chunks of 640 bytes: pushed as batches of at least 6400 bytes, not 30 RPCs.
        for (let i = 0; i < 30; i++) yield* h.audio.emitChunk(micChunk(i, 2000))
        yield* flush
        const midway = (yield* h.gateway.calls).filter((c) => c._tag === "PushAudio")
        expect(midway.length).toBeGreaterThanOrEqual(1)
        expect(midway.length).toBeLessThan(5)

        // Releasing keeps taking the microphone's trailing audio until its final chunk.
        yield* session.send(VoiceEvent.ReleasedTalk)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Thinking")
        expect((yield* h.gateway.calls).some((c) => c._tag === "CloseMic")).toBe(false)
        yield* h.audio.emitChunk(micChunk(30, 2000))
        yield* h.audio.emitChunk(micChunk(31, 0, true))
        yield* flush

        const calls = yield* h.gateway.calls
        const pushes = calls.filter((c) => c._tag === "PushAudio")
        const total = pushes.reduce((n, c) => n + (c._tag === "PushAudio" ? c.byteLength : 0), 0)
        expect(total).toBe(31 * 640)
        expect(pushes.map((c) => (c._tag === "PushAudio" ? c.seq : -1))).toEqual(pushes.map((_, i) => i))
        expect(pushes.every((c) => c._tag === "PushAudio" && c.sessionId === sessionId)).toBe(true)
        // CloseMic is the last mic call, after every push.
        const lastMicCall = calls.filter((c) => c._tag === "PushAudio" || c._tag === "CloseMic").at(-1)
        expect(lastMicCall?._tag).toBe("CloseMic")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("closes the session after the grace period when the final chunk never comes", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        yield* h.audio.emitChunk(micChunk(0, 2000))
        yield* session.send(VoiceEvent.ReleasedTalk)
        yield* flush
        expect((yield* h.gateway.calls).some((c) => c._tag === "CloseMic")).toBe(false)
        yield* TestClock.adjust("700 millis")
        yield* flush
        expect((yield* h.gateway.calls).filter((c) => c._tag === "CloseMic")).toHaveLength(1)
        // Audio after the session closed goes nowhere.
        const pushesBefore = (yield* h.gateway.calls).filter((c) => c._tag === "PushAudio").length
        yield* h.audio.emitChunk(micChunk(1, 2000))
        yield* flush
        expect((yield* h.gateway.calls).filter((c) => c._tag === "PushAudio").length).toBe(pushesBefore)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("leaves Thinking with a caption when the gateway heard nothing", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.setSttResults([new SttResult({ text: "", partial: false, durationMs: 0 })])
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        yield* session.send(VoiceEvent.ReleasedTalk)
        yield* flush
        yield* h.audio.emitChunk(micChunk(0, 0, true))
        yield* flush
        yield* flush
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Idle")
        expect(snap.caption).toContain("didn't catch that")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("stays put with a clear caption when the microphone is denied", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.audio.failCapture(
        new NativeCallError({
          module: "SWAAudioBridge",
          method: "startCapture",
          code: "MIC_PERMISSION_DENIED",
          cause: new Error("Microphone permission denied")
        })
      )
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Idle")
        expect(snap.caption).toContain("Microphone access is off")
        expect((yield* h.gateway.calls).some((c) => c._tag === "OpenMic")).toBe(false)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("Thinking gives up after 90 seconds without a reply", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.setSttResults([new SttResult({ text: "how is the auth work going", partial: false, durationMs: 900 })])
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        yield* session.send(VoiceEvent.ReleasedTalk)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Thinking")
        yield* TestClock.adjust("91 seconds")
        yield* flush
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Idle")
        expect(snap.caption).toContain("No reply yet")
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

describe("playback and barge-in", () => {
  it.effect("stays in the speaking phase until the burst of audio has played", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.gateway.emitEvent(utteranceStarted("utt-1"))
        yield* flush
        // The gateway sends 2 seconds of audio at once, then UtteranceEnded.
        for (let i = 0; i < 10; i++) {
          yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-1", chunk: playbackChunk(i, 200) })
        }
        yield* h.gateway.emitEvent({ _tag: "UtteranceEnded", utteranceId: "utt-1" })
        yield* flush
        expect((yield* h.audio.state).playedChunks).toHaveLength(10)
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")

        yield* TestClock.adjust("1500 millis")
        yield* flush
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")

        yield* TestClock.adjust("1 second")
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Idle")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("barge-in after UtteranceEnded still cuts the voice, and late audio of the cut utterance is dropped", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.gateway.emitEvent(utteranceStarted("utt-2"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-2", chunk: playbackChunk(0, 2000) })
        yield* h.gateway.emitEvent({ _tag: "UtteranceEnded", utteranceId: "utt-2" })
        yield* flush
        yield* TestClock.adjust("500 millis")
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")
        expect((yield* h.audio.state).playbackStopped).toBe(1)
        expect((yield* h.gateway.calls).some((c) => c._tag === "Interrupt")).toBe(true)

        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-2", chunk: playbackChunk(1, 200) })
        yield* flush
        expect((yield* h.audio.state).playedChunks).toHaveLength(1)

        // The old playback timer must not end Listening.
        yield* TestClock.adjust("3 seconds")
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("speech from the other device does not cut off an open microphone", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "HostThinking", heardText: "status of the auth work", targetHint: null })
        yield* h.gateway.emitEvent(utteranceStarted("utt-other"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-other", chunk: playbackChunk(0, 200) })
        yield* flush
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Listening")
        expect((yield* h.audio.state).playedChunks).toHaveLength(0)
        expect(snap.transcript.map((t) => t.text)).toContain("The migration is ready.")
        expect((yield* h.gateway.calls).some((c) => c._tag === "CloseMic")).toBe(false)
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

describe("hands-free", () => {
  it.effect("follows the toggle, not the phase, and tells the gateway", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.gateway.emitEvent(utteranceStarted("utt-3"))
        yield* flush
        // On while an agent speaks: it keeps speaking.
        yield* session.send(VoiceEvent.ToggledHandsFree)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")
        expect((yield* session.snapshot).handsFree).toBe(true)
        // Off while it still speaks: it stays off (the old code turned it back on).
        yield* session.send(VoiceEvent.ToggledHandsFree)
        yield* flush
        expect((yield* session.snapshot).handsFree).toBe(false)
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")

        const setCalls = (yield* h.gateway.calls).filter((c) => c._tag === "SetHandsFree")
        expect(setCalls).toEqual([
          { _tag: "SetHandsFree", enabled: true },
          { _tag: "SetHandsFree", enabled: false }
        ])
        const menu = yield* h.hotkey.menuBarUpdates
        expect(menu.at(-1)?.handsFree).toBe(false)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("the menu's switch only toggles when it disagrees", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.hotkey.emit(HotkeyEvent.SetHandsFree(false))
        yield* flush
        expect((yield* session.snapshot).handsFree).toBe(false)
        yield* h.hotkey.emit(HotkeyEvent.SetHandsFree(true))
        yield* flush
        expect((yield* session.snapshot).phase).toBe("HandsFree")
        yield* h.hotkey.emit(HotkeyEvent.SetHandsFree(true))
        yield* flush
        expect((yield* session.snapshot).phase).toBe("HandsFree")
        yield* h.hotkey.emit(HotkeyEvent.SelectAgent(GEORGE))
        yield* flush
        expect((yield* session.snapshot).focusedAgentId).toBe(GEORGE)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("speech opens a voice-activated session and silence closes it", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.ToggledHandsFree)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("HandsFree")

        // Quiet room: nothing is sent.
        for (let i = 0; i < 20; i++) yield* h.audio.emitChunk(micChunk(i, 20))
        yield* flush
        expect((yield* h.gateway.calls).some((c) => c._tag === "OpenMic")).toBe(false)

        // Speech, then a second of silence.
        for (let i = 20; i < 60; i++) yield* h.audio.emitChunk(micChunk(i, 4000))
        yield* flush
        const opened = (yield* h.gateway.calls).filter((c) => c._tag === "OpenMic")
        expect(opened).toHaveLength(1)
        expect(opened[0]?._tag === "OpenMic" && opened[0].handsFree).toBe(true)
        for (let i = 60; i < 110; i++) yield* h.audio.emitChunk(micChunk(i, 20))
        yield* flush
        expect((yield* h.gateway.calls).filter((c) => c._tag === "CloseMic")).toHaveLength(1)
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

describe("answering from the waiting banner", () => {
  it.effect("RespondPending goes to the agent's request and shows the 3-second receipt once", () =>
    Effect.gen(function*() {
      const h = yield* harness
      const receipt = new ActionReceipt({
        id: "rcpt-77",
        kind: "approved",
        summary: "Approved · Auth refactor",
        heardText: "Approve",
        agentId: GEORGE,
        agentName: "George",
        environment: "work",
        timestampMs: 5
      })
      yield* h.gateway.setRespondResult(receipt)
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.gateway.emitEvent({
          _tag: "AgentWaiting",
          agent: waitingGeorge(approval),
          chime: "work",
          spokenPrompt: "George needs approval."
        })
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Waiting")

        yield* session.send(VoiceEvent.RespondedPending({ agentId: GEORGE, decision: "accept", answer: null }))
        yield* flush
        // The gateway also broadcasts the same receipt.
        yield* h.gateway.emitEvent({ _tag: "ActionExecuted", receipt })
        yield* flush

        const responded = (yield* h.gateway.calls).filter((c) => c._tag === "RespondPending")
        expect(responded).toHaveLength(1)
        expect(responded[0]).toMatchObject({ requestId: "req-george-7", kind: "approval", decision: "accept" })
        const snap = yield* session.snapshot
        expect(snap.activeReceipt?.id).toBe("rcpt-77")
        expect(snap.phase).toBe("Idle")
        expect((yield* h.feedback.cues).filter((c) => c._tag === "ActionConfirmTick")).toHaveLength(1)
        expect((yield* h.audio.state).captureStarted).toBe(0)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a failed answer says so in the caption", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.setRespondResult("request expired")
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.gateway.emitEvent({
          _tag: "AgentWaiting",
          agent: waitingGeorge(approval),
          chime: "work",
          spokenPrompt: "George needs approval."
        })
        yield* flush
        yield* session.send(VoiceEvent.RespondedPending({ agentId: GEORGE, decision: "decline", answer: null }))
        yield* flush
        expect((yield* session.snapshot).caption).toContain("request expired")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("tapping the banner asks to hear the agent without opening the microphone", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.gateway.emitEvent({
          _tag: "AgentWaiting",
          agent: waitingGeorge(approval),
          chime: "work",
          spokenPrompt: "George needs approval."
        })
        yield* flush
        yield* session.send(VoiceEvent.TappedWaitingBanner({ agentId: GEORGE }))
        yield* flush
        expect((yield* h.gateway.calls).filter((c) => c._tag === "HearWaiting")).toEqual([
          { _tag: "HearWaiting", agentId: GEORGE }
        ])
        expect((yield* session.snapshot).phase).toBe("Thinking")
        expect((yield* h.audio.state).captureStarted).toBe(0)
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})
