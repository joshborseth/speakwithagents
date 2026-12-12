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
import { Deferred, Effect, Layer } from "effect"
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

const sessionOf = (call: { readonly _tag: string }) => ("sessionId" in call ? call.sessionId : null)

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

  it.effect("audio the microphone sends before startCapture resolves still reaches the session", () =>
    Effect.gen(function*() {
      const audio = yield* AudioBridge.makeFake()
      const gateway = yield* GatewayClient.makeFake()
      // Native emits its first chunks as soon as the microphone runs, before the
      // startCapture promise resolves (seen in CI: ~300 ms lost on a Mac).
      const eagerMic = Layer.effect(
        AudioBridge,
        Effect.gen(function*() {
          const bridge = yield* AudioBridge
          return {
            ...bridge,
            startCapture: bridge.startCapture.pipe(
              Effect.andThen(audio.emitChunk(micChunk(1, 2000))),
              Effect.andThen(audio.emitChunk(micChunk(2, 2000))),
              Effect.andThen(Effect.yieldNow)
            )
          }
        })
      ).pipe(Layer.provide(audio.layer))
      const sessionLayer = VoiceSession.layerLive.pipe(
        Layer.provide(Layer.mergeAll(
          eagerMic,
          FeedbackService.layerFake,
          LiveActivityService.layerFake,
          GlobalHotkeyService.layerFake,
          gateway.layer
        ))
      )
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")
        yield* audio.emitChunk(micChunk(3, 2000))
        yield* flush
        yield* session.send(VoiceEvent.ReleasedTalk)
        yield* flush
        yield* audio.emitChunk(micChunk(4, 0, true))
        yield* flush
        const pushed = (yield* gateway.calls).reduce((n, c) => n + (c._tag === "PushAudio" ? c.byteLength : 0), 0)
        // Both early chunks, then the one sent while listening.
        expect(pushed).toBe(3 * 640)
      }).pipe(Effect.provide(sessionLayer))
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
  const burst = (h: Effect.Success<typeof harness>, id: string) =>
    Effect.gen(function*() {
      yield* h.gateway.emitEvent(utteranceStarted(id))
      yield* flush
      // The gateway sends 2 seconds of audio at once, then UtteranceEnded.
      for (let i = 0; i < 10; i++) {
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: id, chunk: playbackChunk(i, 200) })
      }
      yield* h.gateway.emitEvent({ _tag: "UtteranceEnded", utteranceId: id })
      yield* flush
    })

  it.effect("ends the speaking phase when native says the audio has played", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* burst(h, "utt-1")
        expect((yield* h.audio.state).playedChunks).toHaveLength(10)
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")

        // A drain long before the end is a gap between chunks: ignored.
        yield* TestClock.adjust("500 millis")
        yield* h.audio.emitPlaybackEnded()
        yield* flush
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")

        // The real end of playback (native sends it ~250 ms after the sound stops).
        yield* TestClock.adjust("1950 millis")
        yield* h.audio.emitPlaybackEnded()
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Idle")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("falls back to the estimated end when native never reports it", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* burst(h, "utt-1b")
        yield* TestClock.adjust("3500 millis")
        yield* flush
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")
        yield* TestClock.adjust("600 millis")
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Idle")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a drain before UtteranceEnded does not end the utterance", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.gateway.emitEvent(utteranceStarted("utt-1c"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-1c", chunk: playbackChunk(0, 200) })
        yield* flush
        yield* TestClock.adjust("300 millis")
        yield* h.audio.emitPlaybackEnded()
        yield* flush
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")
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
        // The toggle's own tick mutes the detector briefly.
        yield* TestClock.adjust("500 millis")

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

describe("hands-free barge-in", () => {
  it.effect("talking over the agent stops playback at once, tells the gateway, drops stale audio and opens a session", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.ToggledHandsFree)
        yield* flush
        yield* TestClock.adjust("500 millis")

        yield* h.gateway.emitEvent(utteranceStarted("utt-hf"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-hf", chunk: playbackChunk(0, 2000) })
        yield* h.gateway.emitEvent({ _tag: "UtteranceEnded", utteranceId: "utt-hf" })
        yield* flush
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")

        // What gets past echo cancellation of the agent's own voice (RMS ~0.024): no barge-in.
        for (let i = 0; i < 40; i++) yield* h.audio.emitChunk(micChunk(i, 800))
        yield* flush
        expect((yield* h.gateway.calls).some((c) => c._tag === "OpenMic")).toBe(false)

        // A chime plays (another agent waits): its sound can't start an utterance either.
        yield* h.gateway.emitEvent({
          _tag: "AgentWaiting",
          agent: new Agent({ ...waitingGeorge(approval), id: AgentId.make("agent-other") }),
          chime: "personal",
          spokenPrompt: "Another agent."
        })
        yield* flush
        for (let i = 40; i < 56; i++) yield* h.audio.emitChunk(micChunk(i, 6000))
        yield* flush
        expect((yield* h.gateway.calls).some((c) => c._tag === "OpenMic")).toBe(false)
        expect((yield* h.audio.state).playbackStopped).toBe(0)

        // The user talks over the agent.
        yield* TestClock.adjust("500 millis")
        for (let i = 56; i < 80; i++) yield* h.audio.emitChunk(micChunk(i, 4000))
        yield* flush
        expect((yield* h.audio.state).playbackStopped).toBe(1)
        const opened = (yield* h.gateway.calls).filter((c) => c._tag === "OpenMic")
        expect(opened).toHaveLength(1)
        expect(opened[0]).toMatchObject({ handsFree: true })
        // OpenMic is the barge-in on its gateway; Interrupt comes after it and spares that gateway,
        // which would otherwise mark the new session's reply stale and drop it.
        const calls = yield* h.gateway.calls
        const interrupts = calls.filter((c) => c._tag === "Interrupt")
        expect(interrupts).toHaveLength(1)
        expect(interrupts[0]).toMatchObject({ exceptMicSession: sessionOf(opened[0]!) })
        expect(calls.findIndex((c) => c._tag === "Interrupt")).toBeGreaterThan(calls.findIndex((c) => c._tag === "OpenMic"))
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("HandsFree")
        expect(snap.bargeInCount).toBe(1)
        // The session gets the speech, preroll included.
        expect((yield* h.gateway.calls).some((c) => c._tag === "PushAudio")).toBe(true)

        // Late audio of the cut-off utterance is dropped.
        const played = (yield* h.audio.state).playedChunks.length
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-hf", chunk: playbackChunk(1, 200) })
        yield* flush
        expect((yield* h.audio.state).playedChunks.length).toBe(played)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("the tail of the agent's voice right after playback does not open a session", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.ToggledHandsFree)
        yield* flush
        yield* TestClock.adjust("500 millis")
        yield* h.gateway.emitEvent(utteranceStarted("utt-tail"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-tail", chunk: playbackChunk(0, 200) })
        yield* h.gateway.emitEvent({ _tag: "UtteranceEnded", utteranceId: "utt-tail" })
        yield* flush
        yield* TestClock.adjust("300 millis")
        yield* h.audio.emitPlaybackEnded()
        yield* flush
        expect((yield* session.snapshot).phase).toBe("HandsFree")
        // Room echo just after the voice stops, loud enough for the normal detector.
        for (let i = 0; i < 12; i++) yield* h.audio.emitChunk(micChunk(i, 3000))
        yield* flush
        expect((yield* h.gateway.calls).some((c) => c._tag === "OpenMic")).toBe(false)
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

describe("failed calls leave Thinking at once", () => {
  it.effect("HearWaiting failing shows the error and returns to the banner", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.failCalls("gateway restarting")
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.gateway.emitEvent({ _tag: "AgentWaiting", agent: waitingGeorge(approval), chime: "work", spokenPrompt: "x" })
        yield* flush
        yield* session.send(VoiceEvent.TappedWaitingBanner({ agentId: GEORGE }))
        yield* flush
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Waiting")
        expect(snap.caption).toContain("gateway restarting")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("RequestMore failing shows the error", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.failCalls("No gateway connected")
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.RequestedMore({ agentId: GEORGE }))
        yield* flush
        expect((yield* session.snapshot).caption).toBe("Couldn't get more: No gateway connected")
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

describe("unheard replies", () => {
  it.effect("a held reply chimes and shows the banner; it goes when resolved elsewhere", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        const idle = new Agent({ ...waitingGeorge(null), status: "idle" })
        yield* h.gateway.emitEvent({ _tag: "AgentsSnapshot", environment: "work", agents: [idle] })
        yield* flush
        yield* h.gateway.emitEvent({
          _tag: "AgentUpdated",
          agent: new Agent({ ...idle, unheardSummary: "George finished the auth refactor." }),
          reason: "run_settled",
          spokenSummary: "George finished the auth refactor."
        })
        yield* flush
        let snap = yield* session.snapshot
        expect(snap.phase).toBe("Waiting")
        expect(snap.waitingBannerAgentId).toBe(GEORGE)
        expect((yield* h.feedback.cues).filter((c) => c._tag === "WaitingChime")).toEqual([
          { _tag: "WaitingChime", environment: "work" }
        ])

        // Heard on the other device (or timed out): the gateway sends the agent without it.
        yield* h.gateway.emitEvent({ _tag: "AgentUpdated", agent: idle })
        yield* flush
        snap = yield* session.snapshot
        expect(snap.phase).toBe("Idle")
        expect(snap.waitingBannerAgentId).toBeNull()
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("the live 'you said' line takes the logged UserSaid id", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.gateway.emitEvent({ _tag: "HostThinking", heardText: "status", targetHint: null, userSaidId: "said-1" })
        yield* flush
        expect((yield* session.snapshot).transcript.map((l) => l.id)).toEqual(["said-1"])
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

describe("capture edge cases", () => {
  /** 100 ms of silence-valued samples: the cadence many devices deliver. */
  const bigChunk = (seq: number, final = false) =>
    new AudioChunk({ seq, pcm16: new Uint8Array(final ? 0 : 3200), sampleRate: 16_000, final })

  it.effect("a capture the system ends (call, Siri) still sends and closes the open session", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        yield* h.audio.emitChunk(micChunk(1, 2000))
        // No release: native ends the capture by itself with its final chunk.
        yield* h.audio.emitChunk(micChunk(2, 0, true))
        yield* flush
        const calls = yield* h.gateway.calls
        expect(calls.filter((c) => c._tag === "CloseMic")).toHaveLength(1)
        expect(calls.filter((c) => c._tag === "PushAudio")).toHaveLength(1)
        // A capture that restarts on its own (seq from 1) doesn't feed the closed session.
        yield* h.audio.emitChunk(micChunk(1, 2000))
        yield* flush
        expect((yield* h.gateway.calls).filter((c) => c._tag === "PushAudio")).toHaveLength(1)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("the detector uses native's rms and times speech in milliseconds of audio (100 ms chunks)", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.ToggledHandsFree)
        yield* flush
        yield* TestClock.adjust("500 millis")
        // The samples are zero; native's rms says someone is talking.
        yield* h.audio.emitChunk(bigChunk(1), 0.004)
        yield* h.audio.emitChunk(bigChunk(2), 0.15)
        yield* flush
        expect((yield* h.gateway.calls).some((c) => c._tag === "OpenMic")).toBe(false)
        yield* h.audio.emitChunk(bigChunk(3), 0.15)
        yield* flush
        // 200 ms of speech > the 120 ms start rule: open, with the preroll.
        expect((yield* h.gateway.calls).filter((c) => c._tag === "OpenMic")).toHaveLength(1)
        // 900 ms of quiet ends it.
        for (let i = 4; i < 14; i++) yield* h.audio.emitChunk(bigChunk(i), 0.003)
        yield* flush
        expect((yield* h.gateway.calls).filter((c) => c._tag === "CloseMic")).toHaveLength(1)
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

describe("review round 3", () => {
  it.effect("push-to-talk barge-in: Interrupt after OpenMic, sparing the new session's gateway", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.gateway.emitEvent(utteranceStarted("utt-ptt"))
        yield* flush
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")
        const calls = yield* h.gateway.calls
        const openIndex = calls.findIndex((c) => c._tag === "OpenMic")
        const interruptIndex = calls.findIndex((c) => c._tag === "Interrupt")
        expect(openIndex).toBeGreaterThanOrEqual(0)
        expect(interruptIndex).toBeGreaterThan(openIndex)
        expect(calls[interruptIndex]).toMatchObject({ exceptMicSession: sessionOf(calls[openIndex]!) })
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a routing failure after transcription leaves Thinking with the reason", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.setSttResults([new SttResult({ text: "approve the migration", partial: false, durationMs: 900 })])
      yield* h.gateway.failMic("close", "routing failed: the host thread is busy")
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        for (let i = 0; i < 12; i++) yield* h.audio.emitChunk(micChunk(i, 3000))
        yield* session.send(VoiceEvent.ReleasedTalk)
        yield* h.audio.emitChunk(micChunk(12, 0, true))
        yield* flush
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Idle")
        expect(snap.caption).toBe("That didn't go through: routing failed: the host thread is busy")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a hands-free utterance whose routing fails goes back to listening, with the reason", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.setSttResults([new SttResult({ text: "status", partial: false, durationMs: 400 })])
      yield* h.gateway.failMic("close", "routing failed")
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.ToggledHandsFree)
        yield* flush
        yield* TestClock.adjust("500 millis")
        for (let i = 0; i < 20; i++) yield* h.audio.emitChunk(micChunk(i, 3000))
        yield* flush
        // The gateway says what it heard (Thinking, which sends the utterance as it is), then can't route it.
        yield* h.gateway.emitEvent({ _tag: "HostThinking", heardText: "status", targetHint: null })
        yield* flush
        expect((yield* h.gateway.calls).filter((c) => c._tag === "CloseMic")).toHaveLength(1)
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("HandsFree")
        expect(snap.caption).toBe("That didn't go through: routing failed")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a mic session that can't open leaves Listening at once with the reason", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.failMic("open", "The Work gateway is offline")
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Idle")
        expect(snap.caption).toBe("Couldn't reach the gateway: The Work gateway is offline")
        expect((yield* h.audio.state).captureStopped).toBe(1)
        // Releasing afterwards does nothing more.
        yield* session.send(VoiceEvent.ReleasedTalk)
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Idle")
        expect((yield* h.gateway.calls).some((c) => c._tag === "CloseMic")).toBe(false)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("the system ending a held capture: nothing heard settles now, words go to Thinking", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        yield* h.audio.emitChunk(micChunk(1, 2000))
        yield* h.audio.emitChunk(micChunk(2, 0, true))
        yield* flush
        let snap = yield* session.snapshot
        expect(snap.phase).toBe("Idle")
        expect(snap.caption).toBe("I didn't catch that. Hold to talk and try again.")

        yield* h.gateway.setSttResults([new SttResult({ text: "what is George doing", partial: false, durationMs: 800 })])
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        yield* h.audio.emitChunk(micChunk(1, 2000))
        yield* h.audio.emitChunk(micChunk(2, 0, true))
        yield* flush
        snap = yield* session.snapshot
        expect(snap.phase).toBe("Thinking")
        expect((yield* h.audio.state).captureStopped).toBe(2)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("audio captured while OpenMic is still on its way reaches the session", () =>
    Effect.gen(function*() {
      const h = yield* harness
      const gate = yield* Deferred.make<void>()
      yield* h.gateway.holdOpenMic(Deferred.await(gate))
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        // The first words arrive before OpenMic has gone out.
        for (let i = 0; i < 3; i++) yield* h.audio.emitChunk(micChunk(i, 2500))
        yield* flush
        yield* Deferred.succeed(gate, undefined)
        yield* flush
        yield* session.send(VoiceEvent.ReleasedTalk)
        yield* h.audio.emitChunk(micChunk(3, 0, true))
        yield* flush
        const pushed = (yield* h.gateway.calls).reduce(
          (n, c) => n + (c._tag === "PushAudio" ? c.byteLength : 0),
          0
        )
        expect(pushed).toBe(3 * 640)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("agents already waiting in a snapshot get their banner; a snapshot that clears them ends it", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        // Reconnected: Idle before the first snapshot.
        yield* h.gateway.setConnected({ personalConnected: false, workConnected: false })
        yield* flush
        yield* h.gateway.setConnected({ personalConnected: true, workConnected: true })
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Idle")
        yield* h.gateway.emitEvent({ _tag: "AgentsSnapshot", environment: "work", agents: [waitingGeorge(approval)] })
        yield* flush
        let snap = yield* session.snapshot
        expect(snap.phase).toBe("Waiting")
        expect(snap.waitingBannerAgentId).toBe(GEORGE)
        expect(snap.caption).toBe("Tap the banner above to hear George.")

        yield* h.gateway.emitEvent({
          _tag: "AgentsSnapshot",
          environment: "work",
          agents: [new Agent({ ...waitingGeorge(null), status: "working" })]
        })
        yield* flush
        snap = yield* session.snapshot
        expect(snap.phase).toBe("Idle")
        expect(snap.waitingBannerAgentId).toBeNull()
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a session reset turns hands-free off in the gateway client too", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.ToggledHandsFree)
        yield* flush
        yield* session.reset("live")
        yield* flush
        expect((yield* session.snapshot).handsFree).toBe(false)
        expect((yield* h.gateway.calls).filter((c) => c._tag === "SetHandsFree")).toEqual([
          { _tag: "SetHandsFree", enabled: true },
          { _tag: "SetHandsFree", enabled: false }
        ])
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("turning hands-free off while an agent waits shows its banner", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.ToggledHandsFree)
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "AgentWaiting", agent: waitingGeorge(approval), chime: "work", spokenPrompt: "x" })
        yield* flush
        expect((yield* session.snapshot).phase).toBe("HandsFree")
        yield* session.send(VoiceEvent.ToggledHandsFree)
        yield* flush
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Waiting")
        expect(snap.waitingBannerAgentId).toBe(GEORGE)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("routing to a focused agent names it, not its thread id", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.gateway.emitEvent({ _tag: "AgentsSnapshot", environment: "work", agents: [new Agent({ ...waitingGeorge(null), status: "working" })] })
        yield* h.gateway.emitEvent({ _tag: "HostThinking", heardText: "status", targetHint: GEORGE })
        yield* flush
        const snap = yield* session.snapshot
        expect(snap.caption).toBe("Routing to George")
        expect(snap.activeSpeaker.threadTitle).toBe("Routing to George")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("words from another device while this one speaks stop its playback", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.gateway.emitEvent(utteranceStarted("utt-a"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-a", chunk: playbackChunk(0, 500) })
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "HostThinking", heardText: "stop", targetHint: null })
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Thinking")
        expect((yield* h.audio.state).playbackStopped).toBe(1)
        const played = (yield* h.audio.state).playedChunks.length
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-a", chunk: playbackChunk(1, 500) })
        yield* flush
        expect((yield* h.audio.state).playedChunks.length).toBe(played)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("one voice at a time: a new utterance from the other gateway replaces the one playing", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* h.gateway.emitEvent(utteranceStarted("utt-work"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-work", chunk: playbackChunk(0, 500) })
        yield* flush
        const puck = personaById("puck")!
        yield* h.gateway.emitEvent({
          ...utteranceStarted("utt-personal"),
          agentId: AgentId.make("agent-puck"),
          agentName: puck.name,
          environment: "personal",
          colorHex: puck.colorHex,
          accentHex: puck.accentHex,
          text: "The tiles are done."
        } as GatewayEvent)
        yield* flush
        expect((yield* h.audio.state).playbackStopped).toBe(1)
        expect((yield* session.snapshot).activeSpeaker.name).toBe("Puck")
        // The cut utterance's late audio is dropped; the new one plays.
        const before = (yield* h.audio.state).playedChunks.length
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-work", chunk: playbackChunk(1, 500) })
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-personal", chunk: playbackChunk(0, 500) })
        yield* flush
        expect((yield* h.audio.state).playedChunks.length).toBe(before + 1)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("going to the background sends a held push-to-talk; coming back re-checks the gateways", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* session.send(VoiceEvent.PressedTalk)
        yield* flush
        yield* h.audio.emitChunk(micChunk(1, 2000))
        yield* session.send(VoiceEvent.ForegroundChanged({ active: false }))
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Thinking")
        expect((yield* h.audio.state).captureStopped).toBe(1)
        yield* TestClock.adjust("700 millis")
        yield* flush
        expect((yield* h.gateway.calls).filter((c) => c._tag === "CloseMic")).toHaveLength(1)

        expect((yield* h.gateway.calls).some((c) => c._tag === "Resync")).toBe(false)
        yield* session.send(VoiceEvent.ForegroundChanged({ active: true }))
        yield* flush
        expect((yield* h.gateway.calls).filter((c) => c._tag === "Resync")).toHaveLength(1)
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})
