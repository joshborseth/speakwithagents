import { describe, expect, it } from "@effect/vitest"
import {
  ActionReceipt,
  Agent,
  AgentId,
  AudioChunk,
  type Environment,
  type GatewayEvent,
  HOST_MOVEMENT,
  HOST_PERSONA,
  PendingQuestion,
  personaById,
  SttResult
} from "@swa/protocol"
import { Deferred, type Duration, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import {
  MIC_DENIED_CAPTION,
  MIC_DENIED_NOTICE,
  MIC_LOST_NOTICE,
  MIC_RETRYING_CAPTION,
  QUIET_CAPTION,
  VoiceEvent,
  VoiceSession
} from "../src/machine/VoiceMachine.ts"
import { AudioBridge } from "../src/services/AudioBridge.ts"
import { FeedbackService } from "../src/services/FeedbackService.ts"
import { type GatewayCall, GatewayClient } from "../src/services/GatewayClient.ts"
import { GlobalHotkeyService, HotkeyEvent } from "../src/services/GlobalHotkeyService.ts"
import { LiveActivityService } from "../src/services/LiveActivityService.ts"
import { NativeCallError } from "../src/services/NativeModule.ts"

/** Lets the machine, the uplink and the fakes run (a few fibers hand work to each other). */
const flush = Effect.gen(function*() {
  for (let i = 0; i < 6; i++) {
    yield* Effect.yieldNow
    yield* TestClock.adjust("1 millis")
    yield* Effect.yieldNow
  }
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
type Harness = Effect.Success<typeof harness>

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

const LOUD = 3_000

/** The user starts talking: `chunks` × 20 ms of speech (enough to start an utterance, even over the app). */
const startTalking = (h: Harness, chunks = 20) =>
  Effect.gen(function*() {
    for (let i = 0; i < chunks; i++) yield* h.audio.emitChunk(micChunk(i, LOUD))
    yield* flush
  })

/** More speech, then a second of silence: the endpointer ends the utterance. */
const finishTalking = (h: Harness, chunks = 5) =>
  Effect.gen(function*() {
    for (let i = 0; i < chunks; i++) yield* h.audio.emitChunk(micChunk(100 + i, LOUD))
    for (let i = 0; i < 50; i++) yield* h.audio.emitChunk(micChunk(200 + i, 0))
    yield* flush
    yield* flush
  })

const utter = (h: Harness) => Effect.andThen(startTalking(h), finishTalking(h))

/** `ms` of 24 kHz PCM16 playback audio. */
const playbackChunk = (seq: number, ms: number) =>
  new AudioChunk({ seq, pcm16: new Uint8Array(Math.round(24 * ms) * 2), sampleRate: 24_000, final: false })

const george = personaById("george")!
const GEORGE = AgentId.make("agent-george")

const agentLine = (
  utteranceId: string,
  options: { readonly environment?: Environment; readonly unprompted?: boolean; readonly text?: string } = {}
): GatewayEvent => ({
  _tag: "UtteranceStarted",
  utteranceId,
  speaker: "agent",
  agentId: GEORGE,
  agentName: george.name,
  threadTitle: "Auth refactor",
  environment: options.environment ?? "work",
  colorHex: george.colorHex,
  accentHex: george.accentHex,
  movement: george.movement,
  text: options.text ?? "The migration is ready.",
  canExpandMore: false,
  attachments: [],
  ...(options.unprompted === undefined ? {} : { unprompted: options.unprompted })
})

const hostLine = (utteranceId: string, environment: Environment = "personal"): GatewayEvent => ({
  _tag: "UtteranceStarted",
  utteranceId,
  speaker: "host",
  agentId: null,
  agentName: HOST_PERSONA.name,
  threadTitle: "Status",
  environment,
  colorHex: HOST_PERSONA.colorHex,
  accentHex: HOST_PERSONA.accentHex,
  movement: HOST_MOVEMENT,
  text: "Everyone is busy.",
  canExpandMore: false,
  attachments: []
})

/** The gateway sends an utterance's audio and its end; native then says it played out. */
const playOut = (h: Harness, utteranceId: string, ms = 200) =>
  Effect.gen(function*() {
    yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId, chunk: playbackChunk(0, ms) })
    yield* h.gateway.emitEvent({ _tag: "UtteranceEnded", utteranceId })
    yield* flush
    yield* TestClock.adjust(`${ms} millis`)
    yield* h.audio.emitPlaybackEnded("drained")
    yield* flush
  })

const waitingGeorge = new Agent({
  id: GEORGE,
  projectId: "proj-auth",
  projectName: "Core Auth",
  title: "Auth refactor",
  environment: "work",
  persona: george,
  status: "waiting",
  pending: new PendingQuestion({ requestId: "req-7", kind: "approval", summary: "Wants to run a migration", options: [] }),
  hasMoreDetail: false,
  updatedAtMs: 1
})

const heard = (text: string) => [new SttResult({ text, partial: false, durationMs: 5 })]

const ofTag = <T extends GatewayCall["_tag"]>(calls: ReadonlyArray<GatewayCall>, tag: T) =>
  calls.filter((c): c is Extract<GatewayCall, { _tag: T }> => c._tag === tag)

const cueTags = (h: Harness) => Effect.map(h.feedback.cues, (cues) => cues.map((c) => c._tag))

const captureError = new NativeCallError({
  module: "SWAAudioBridge",
  method: "startCapture",
  code: "AUDIO_CAPTURE_ERROR",
  cause: null
})

const deniedError = new NativeCallError({
  module: "SWAAudioBridge",
  method: "startCapture",
  code: "MIC_PERMISSION_DENIED",
  cause: new Error("Microphone permission denied")
})

describe("always listening (live gateway)", () => {
  it.effect("opens the microphone once connected and tells the gateways it is live", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Listening")
        expect(snap.muted).toBe(false)
        expect(snap.presence).toBe("live")
        expect(snap.caption).toBe("")
        expect(snap.activeSpeaker.name).toBe(HOST_PERSONA.name)
        expect((yield* h.audio.state).captureStarted).toBe(1)
        const calls = yield* h.gateway.calls
        expect(ofTag(calls, "SetPresence").map((c) => c.presence)).toEqual(["live"])
        // Silence opens nothing.
        for (let i = 0; i < 30; i++) yield* h.audio.emitChunk(micChunk(i, 0))
        yield* flush
        expect(ofTag(yield* h.gateway.calls, "OpenMic")).toHaveLength(0)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("speech -> Hearing, its end -> sent to the gateways, handled -> Thinking with the pulse", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.setSttResults(heard("Nova, how is everyone doing?"))
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* startTalking(h)
        const hearing = yield* session.snapshot
        expect(hearing.phase).toBe("Hearing")
        expect(hearing.caption).toBe("")
        expect(hearing.activeSpeaker.kind).toBe("you")
        const opened = ofTag(yield* h.gateway.calls, "OpenMic")
        expect(opened).toHaveLength(1)
        // Out of the blue: every gateway gets it as ambient.
        expect(opened[0]!.attention).toEqual({ personal: "ambient", work: "ambient" })

        yield* finishTalking(h)
        const calls = yield* h.gateway.calls
        const pushes = ofTag(calls, "PushAudio")
        expect(pushes.length).toBeGreaterThan(0)
        expect(pushes.every((p) => p.sessionId === opened[0]!.sessionId)).toBe(true)
        expect(pushes.map((p) => p.seq)).toEqual(pushes.map((_, i) => i))
        expect(ofTag(calls, "CloseMic")).toHaveLength(1)
        const thinking = yield* session.snapshot
        expect(thinking.phase).toBe("Thinking")
        expect(thinking.caption).toBe("“Nova, how is everyone doing?”")
        expect(yield* cueTags(h)).toEqual(["ThinkingPulse"])
        // The microphone never stopped.
        expect((yield* h.audio.state).captureStopped).toBe(0)
        // The "you said" line passes.
        yield* TestClock.adjust("5 seconds")
        yield* flush
        expect((yield* session.snapshot).caption).toBe("")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("words every gateway left alone, or no words at all, go back to Listening silently", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.setSttResults([
        new SttResult({ text: "", partial: false, durationMs: 5, handled: false, ignoredReason: "not_addressed" })
      ])
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* utter(h)
        let snap = yield* session.snapshot
        expect(snap.phase).toBe("Listening")
        expect(snap.caption).toBe("")
        expect(yield* h.feedback.cues).toEqual([])

        yield* h.gateway.setSttResults([new SttResult({ text: "", partial: false, durationMs: 0 })])
        yield* utter(h)
        snap = yield* session.snapshot
        expect(snap.phase).toBe("Listening")
        expect(snap.caption).toBe("")
        expect(yield* h.feedback.cues).toEqual([])
        expect(ofTag(yield* h.gateway.calls, "CloseMic")).toHaveLength(2)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("says so briefly when no gateway could take the utterance", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.failMic("open", "No gateway connected")
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* utter(h)
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Listening")
        expect(snap.caption).toContain("Couldn't reach your agents")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a handled utterance opens the window for its gateway: the next one is a follow-up there only", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.setSttResults(heard("George, rebase onto main"), "work")
      yield* Effect.gen(function*() {
        yield* flush
        yield* utter(h)
        yield* TestClock.adjust("3 seconds")
        yield* startTalking(h)
        yield* finishTalking(h)
        yield* TestClock.adjust("9 seconds")
        yield* utter(h)
        const opened = ofTag(yield* h.gateway.calls, "OpenMic").map((c) => c.attention)
        expect(opened).toEqual([
          { personal: "ambient", work: "ambient" },
          { personal: "ambient", work: "followUp" },
          // The window closed: out of the blue again.
          { personal: "ambient", work: "ambient" }
        ])
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("an utterance that finished playing opens the window for the gateway that spoke", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent(hostLine("utt-1", "personal"))
        yield* flush
        expect((yield* session.snapshot).phase).toBe("HostSpeaking")
        yield* playOut(h, "utt-1")
        expect((yield* session.snapshot).phase).toBe("Listening")
        yield* TestClock.adjust("1 second")
        yield* utter(h)
        expect(ofTag(yield* h.gateway.calls, "OpenMic")[0]!.attention).toEqual({ personal: "followUp", work: "ambient" })
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("barge-in: talking over the app cuts it at once, drops what waits, and is a follow-up for the speaker", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent(agentLine("utt-george", { environment: "work" }))
        yield* h.gateway.emitEvent(hostLine("utt-host", "personal"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-george", chunk: playbackChunk(0, 2000) })
        yield* flush
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")
        // A quiet voice under the agent's speech does not cut in (barge-in thresholds).
        for (let i = 0; i < 40; i++) yield* h.audio.emitChunk(micChunk(i, 600))
        yield* flush
        expect(ofTag(yield* h.gateway.calls, "OpenMic")).toHaveLength(0)

        yield* startTalking(h)
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Hearing")
        expect((yield* h.audio.state).playbackStopped).toBe(1)
        expect(ofTag(yield* h.gateway.calls, "OpenMic")[0]!.attention).toEqual({ personal: "ambient", work: "followUp" })
        // No snap sound: it would land in the recording.
        expect(yield* h.feedback.cues).toEqual([])
        // The queued host line was dropped with it.
        yield* finishTalking(h)
        expect((yield* session.snapshot).phase).toBe("Listening")
        expect((yield* h.audio.state).playedChunks).toHaveLength(1)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("an utterance in flight is never cut by remote events; speech that starts meanwhile is dropped", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.setSttResults([
        new SttResult({ text: "", partial: false, durationMs: 5, handled: false, ignoredReason: "not_addressed" })
      ])
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* startTalking(h)
        // Another device's words and a reply arrive mid-utterance.
        yield* h.gateway.emitEvent({ _tag: "HostThinking", heardText: "status", targetHint: null })
        yield* h.gateway.emitEvent(hostLine("utt-other", "personal"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-other", chunk: playbackChunk(0, 300) })
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Hearing")
        expect(ofTag(yield* h.gateway.calls, "CloseMic")).toHaveLength(0)
        expect((yield* h.audio.state).playedChunks).toHaveLength(0)
        yield* startTalking(h, 30)
        expect(ofTag(yield* h.gateway.calls, "CloseMic")).toHaveLength(0)

        yield* finishTalking(h)
        const calls = yield* h.gateway.calls
        expect(ofTag(calls, "OpenMic")).toHaveLength(1)
        expect(ofTag(calls, "CloseMic")).toHaveLength(1)
        // Every captured byte went out in the one utterance.
        const total = ofTag(calls, "PushAudio").reduce((n, p) => n + p.byteLength, 0)
        expect(total).toBeGreaterThanOrEqual((20 + 30 + 5) * 640)
        // The reply that started over the user was dropped (the gateway cut it and replays it
        // when the capture was noise), and the other device's words only reached the transcript.
        let snap = yield* session.snapshot
        expect(snap.phase).toBe("Listening")
        expect(snap.transcript.map((t) => t.text)).toContain("status")
        expect((yield* h.audio.state).playedChunks).toHaveLength(0)

        // The gateway's replay plays once.
        yield* h.gateway.emitEvent(hostLine("utt-other-again", "personal"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-other-again", chunk: playbackChunk(1, 300) })
        yield* flush
        snap = yield* session.snapshot
        expect(snap.phase).toBe("HostSpeaking")
        expect((yield* h.audio.state).playedChunks.map((c) => c.seq)).toEqual([1])
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("another device's words show in the transcript only: no Thinking here", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "HostThinking", heardText: "Nova, status", targetHint: null })
        yield* flush
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("Listening")
        expect(snap.caption).toBe("")
        expect(snap.transcript.at(-1)?.text).toBe("Nova, status")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a follow-up's reply that starts before its outcome is not followed by Thinking", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.setSttResults(heard("George, rebase onto main"), "work")
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.setConnected({ personalConnected: true, workConnected: true })
        const gate = yield* Deferred.make<void>()
        yield* h.gateway.holdAnswers(Deferred.await(gate))
        yield* utter(h)
        expect((yield* session.snapshot).phase).toBe("Hearing")
        // The gateway routes the follow-up first: the reply starts before the outcome comes.
        yield* h.gateway.emitEvent(agentLine("utt-reply", { environment: "work", text: "Rebasing now." }))
        yield* flush
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")
        yield* Deferred.succeed(gate, undefined)
        yield* flush
        let snap = yield* session.snapshot
        expect(snap.phase).toBe("AgentSpeaking")
        expect(snap.caption).toBe("Rebasing now.")
        expect(yield* h.feedback.cues).toEqual([])
        yield* playOut(h, "utt-reply")
        snap = yield* session.snapshot
        expect(snap.phase).toBe("Listening")
        expect(snap.caption).toBe("")

        // A late outcome that heard nothing doesn't disturb the reply either.
        yield* h.gateway.setSttResults([
          new SttResult({ text: "", partial: false, durationMs: 5, handled: false, ignoredReason: "side_speech" })
        ])
        const gate2 = yield* Deferred.make<void>()
        yield* h.gateway.holdAnswers(Deferred.await(gate2))
        yield* utter(h)
        yield* h.gateway.emitEvent(agentLine("utt-reply-2", { environment: "work", text: "Done." }))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-reply-2", chunk: playbackChunk(0, 500) })
        yield* flush
        yield* Deferred.succeed(gate2, undefined)
        yield* flush
        snap = yield* session.snapshot
        expect(snap.phase).toBe("AgentSpeaking")
        expect(snap.caption).toBe("Done.")
        expect((yield* h.audio.state).playbackStopped).toBe(0)
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

describe("mute", () => {
  it.effect("a mute while the microphone is still starting never leaves it open", () =>
    Effect.gen(function*() {
      const h = yield* harness
      // Native takes a moment to open the microphone; the mute's stop arrives before it has.
      yield* h.audio.slowCapture("200 millis")
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        expect((yield* h.audio.state).capturing).toBe(false)
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        expect((yield* session.snapshot).muted).toBe(true)
        yield* TestClock.adjust("300 millis")
        yield* flush
        expect((yield* h.audio.state).capturing).toBe(false)

        // Unmuting opens it again, and this time it stays open.
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        yield* TestClock.adjust("300 millis")
        yield* flush
        expect((yield* session.snapshot).muted).toBe(false)
        expect((yield* h.audio.state).capturing).toBe(true)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a tap mutes: microphone off, nothing plays or chimes, gateways told; a tap unmutes", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent(hostLine("utt-1"))
        yield* flush
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        let snap = yield* session.snapshot
        expect(snap.phase).toBe("Muted")
        expect(snap.muted).toBe(true)
        expect(snap.presence).toBe("muted")
        expect(snap.caption).toBe("Muted")
        expect((yield* h.audio.state).captureStopped).toBe(1)
        expect((yield* h.audio.state).playbackStopped).toBe(1)
        expect(yield* cueTags(h)).toEqual(["BargeInSnap"])
        expect(ofTag(yield* h.gateway.calls, "SetPresence").map((c) => c.presence)).toEqual(["live", "muted"])

        // While muted: lines and the roster update, nothing plays, nothing chimes.
        yield* h.gateway.emitEvent(agentLine("utt-2"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-2", chunk: playbackChunk(0, 100) })
        yield* h.gateway.emitEvent({ _tag: "AgentWaiting", agent: waitingGeorge, chime: "work", spokenPrompt: "?" })
        yield* utter(h)
        yield* flush
        snap = yield* session.snapshot
        expect(snap.phase).toBe("Muted")
        expect(snap.caption).toBe("The migration is ready.")
        expect(snap.needsYouAgentId).toBe(GEORGE)
        expect(snap.transcript.map((t) => t.id)).toContain("utt-2")
        expect((yield* h.audio.state).playedChunks).toHaveLength(0)
        expect(yield* cueTags(h)).toEqual(["BargeInSnap"])
        expect(ofTag(yield* h.gateway.calls, "OpenMic")).toHaveLength(0)

        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        snap = yield* session.snapshot
        expect(snap.phase).toBe("Listening")
        expect(snap.presence).toBe("live")
        expect((yield* h.audio.state).captureStarted).toBe(2)
        expect(yield* cueTags(h)).toEqual(["BargeInSnap", "PressToTalkTick"])
        expect(ofTag(yield* h.gateway.calls, "SetPresence").map((c) => c.presence)).toEqual(["live", "muted", "live"])
        // The conversation window opens on the primary.
        yield* TestClock.adjust("500 millis")
        yield* utter(h)
        expect(ofTag(yield* h.gateway.calls, "OpenMic")[0]!.attention).toEqual({ personal: "followUp", work: "ambient" })
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("the Mac hotkey toggles mute (its release is ignored) and the menu switch sets it", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.hotkey.emit(HotkeyEvent.ToggleMute)
        yield* flush
        expect((yield* session.snapshot).muted).toBe(true)
        expect((yield* h.hotkey.menuBarUpdates).at(-1)).toMatchObject({ handsFree: false, status: "Muted" })
        yield* h.hotkey.emit(HotkeyEvent.ToggleMute)
        yield* flush
        expect((yield* session.snapshot).muted).toBe(false)
        // The switch says what it now shows; the same state again changes nothing.
        yield* h.hotkey.emit(HotkeyEvent.SetLive(true))
        yield* flush
        expect((yield* session.snapshot).muted).toBe(false)
        yield* h.hotkey.emit(HotkeyEvent.SetLive(false))
        yield* flush
        expect((yield* session.snapshot).muted).toBe(true)
        yield* h.hotkey.emit(HotkeyEvent.SetLive(true))
        yield* flush
        expect((yield* session.snapshot).muted).toBe(false)
        expect((yield* h.hotkey.menuBarUpdates).at(-1)).toMatchObject({ handsFree: true, status: "Listening" })
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a gateway's PresenceRequested switches live and focus", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "focus" })
        yield* flush
        let snap = yield* session.snapshot
        expect(snap.presence).toBe("focus")
        expect(snap.phase).toBe("Listening")
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "live" })
        yield* flush
        snap = yield* session.snapshot
        expect(snap.presence).toBe("live")
        expect(ofTag(yield* h.gateway.calls, "SetPresence").map((c) => c.presence)).toEqual(["live", "focus", "live"])
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

const notAddressed = [
  new SttResult({ text: "", partial: false, durationMs: 5, handled: false, ignoredReason: "not_addressed" })
]

describe("quiet (asked for by voice)", () => {
  it.effect("keeps the microphone open, tells every gateway muted, plays nothing and sends every utterance as ambient", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.setConnected({ personalConnected: true, workConnected: true })
        yield* flush
        // Personal is speaking (its window would make the next utterance a follow-up there).
        yield* h.gateway.emitEvent(hostLine("utt-1", "personal"))
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "muted" })
        yield* flush
        let snap = yield* session.snapshot
        expect(snap.muted).toBe(false)
        expect(snap.presence).toBe("muted")
        expect(snap.phase).toBe("Muted")
        expect(snap.caption).toBe(QUIET_CAPTION)
        expect(snap.caption).toBe("Quiet. Say “Nova”.")
        expect((yield* h.audio.state).captureStopped).toBe(0)
        expect((yield* h.audio.state).playbackStopped).toBe(1)
        expect(yield* cueTags(h)).toEqual(["BargeInSnap"])
        expect(ofTag(yield* h.gateway.calls, "SetPresence").map((c) => c.presence)).toEqual(["live", "muted"])
        expect((yield* h.hotkey.menuBarUpdates).at(-1)).toMatchObject({ status: "Quiet", handsFree: true })
        expect((yield* h.liveActivity.updates).at(-1)).toMatchObject({ phase: "Muted", quiet: true, status: QUIET_CAPTION })

        // Nothing plays or chimes, asked for or not.
        yield* h.feedback.clear
        yield* h.gateway.emitEvent(agentLine("utt-2", { unprompted: true }))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-2", chunk: playbackChunk(0, 100) })
        yield* h.gateway.emitEvent({ _tag: "AgentWaiting", agent: waitingGeorge, chime: "work", spokenPrompt: "?" })
        yield* h.gateway.emitEvent(hostLine("utt-3", "personal"))
        yield* flush
        expect((yield* h.audio.state).playedChunks).toHaveLength(0)
        expect(yield* h.feedback.cues).toEqual([])
        expect((yield* session.snapshot).caption).toBe(QUIET_CAPTION)

        // Speech still goes out (once the snap's echo has passed), as ambient everywhere; the
        // orb stays calm meanwhile.
        yield* TestClock.adjust("1 second")
        yield* h.gateway.setSttResults(notAddressed)
        yield* startTalking(h)
        expect((yield* session.snapshot).phase).toBe("Muted")
        yield* finishTalking(h)
        expect(ofTag(yield* h.gateway.calls, "OpenMic").map((c) => c.attention)).toEqual([
          { personal: "ambient", work: "ambient" }
        ])
        snap = yield* session.snapshot
        expect(snap.presence).toBe("muted")
        expect(snap.phase).toBe("Muted")
        expect(yield* h.feedback.cues).toEqual([])
        expect((yield* h.audio.state).captureStarted).toBe(1)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("focus, then quiet, then \"Nova\": the reply to it wakes the app back in focus, not on the outcome alone", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "focus" })
        yield* flush
        // "Nova, go quiet": its own outcome arrives after the request and must not wake it.
        yield* h.gateway.setSttResults(heard("Nova, go quiet"))
        const gate = yield* Deferred.make<void>()
        yield* h.gateway.holdAnswers(Deferred.await(gate))
        yield* utter(h)
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "muted" })
        yield* flush
        yield* Deferred.succeed(gate, undefined)
        yield* flush
        let snap = yield* session.snapshot
        expect(snap.presence).toBe("muted")
        expect(snap.caption).toBe(QUIET_CAPTION)
        yield* h.gateway.holdAnswers(null)
        yield* h.feedback.clear
        yield* TestClock.adjust("1 second")

        // "Nova": handled, but the outcome alone doesn't wake it (the words may be "go quiet").
        yield* h.gateway.setSttResults(heard("Nova"))
        yield* utter(h)
        snap = yield* session.snapshot
        expect(snap).toMatchObject({ muted: false, presence: "muted", phase: "Muted", caption: QUIET_CAPTION })
        expect(ofTag(yield* h.gateway.calls, "SetPresence").map((c) => c.presence)).toEqual(["live", "focus", "muted"])
        expect(yield* h.feedback.cues).toEqual([])

        // The gateway's "I'm here." to it wakes the app, back in focus, and plays.
        yield* h.gateway.emitEvent(hostLine("utt-here"))
        yield* flush
        snap = yield* session.snapshot
        expect(snap).toMatchObject({ muted: false, presence: "focus", phase: "HostSpeaking" })
        expect(ofTag(yield* h.gateway.calls, "SetPresence").map((c) => c.presence)).toEqual([
          "live",
          "focus",
          "muted",
          "focus"
        ])
        expect((yield* h.audio.state).captureStopped).toBe(0)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("\"Nova, go quiet\" while already quiet stays quiet, in either order, with no second snap", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "muted" })
        yield* flush
        yield* TestClock.adjust("1 second")
        yield* h.gateway.setSttResults(heard("Nova, go quiet"))

        // The handled outcome first (the gateway answers before it routes), then the request.
        yield* utter(h)
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "muted" })
        yield* flush
        // The request first, then the outcome.
        const gate = yield* Deferred.make<void>()
        yield* h.gateway.holdAnswers(Deferred.await(gate))
        yield* utter(h)
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "muted" })
        yield* flush
        yield* Deferred.succeed(gate, undefined)
        yield* flush

        expect(yield* session.snapshot).toMatchObject({ muted: false, presence: "muted", caption: QUIET_CAPTION })
        expect(ofTag(yield* h.gateway.calls, "SetPresence").map((c) => c.presence)).toEqual(["live", "muted"])
        expect(yield* cueTags(h)).toEqual(["BargeInSnap"])
        // Nothing was left pending: a reply to someone else afterwards doesn't wake it.
        yield* h.gateway.emitEvent(hostLine("utt-other"))
        yield* flush
        expect(yield* session.snapshot).toMatchObject({ presence: "muted", phase: "Muted" })
        expect((yield* h.audio.state).playedChunks).toHaveLength(0)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("quiet with a capture whose outcome is unknown or unhandled, another device's reply wakes nothing", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "muted" })
        yield* flush
        yield* TestClock.adjust("1 second")
        // Room speech is being transcribed when the Mac's reply arrives on every device.
        yield* h.gateway.setSttResults(notAddressed)
        const gate = yield* Deferred.make<void>()
        yield* h.gateway.holdAnswers(Deferred.await(gate))
        yield* utter(h)
        yield* h.gateway.emitEvent(hostLine("utt-for-the-mac"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-for-the-mac", chunk: playbackChunk(0, 300) })
        yield* flush
        expect(yield* session.snapshot).toMatchObject({ presence: "muted", phase: "Muted" })
        // Left alone: still nothing.
        yield* Deferred.succeed(gate, undefined)
        yield* flush
        yield* h.gateway.emitEvent(hostLine("utt-for-the-mac-2"))
        yield* flush
        expect(yield* session.snapshot).toMatchObject({ presence: "muted", phase: "Muted" })
        expect((yield* h.audio.state).playedChunks).toHaveLength(0)
        expect(ofTag(yield* h.gateway.calls, "SetPresence").map((c) => c.presence)).toEqual(["live", "muted"])
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("the action a handled utterance asked for wakes it; with no reply in time it stays quiet", () =>
    Effect.gen(function*() {
      const h = yield* harness
      const receipt = new ActionReceipt({
        id: "rcpt-quiet",
        kind: "approved",
        summary: "Approved George's migration",
        heardText: "Nova, approve George",
        agentId: GEORGE,
        agentName: "George",
        environment: "work",
        timestampMs: 1
      })
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "muted" })
        yield* flush
        yield* TestClock.adjust("1 second")
        yield* h.gateway.setSttResults(heard("Nova, what's new"))

        // Handled, then nothing comes back: the marker expires with the reply timeout.
        yield* utter(h)
        yield* TestClock.adjust("46 seconds")
        yield* flush
        yield* h.gateway.emitEvent(hostLine("utt-late"))
        yield* flush
        expect(yield* session.snapshot).toMatchObject({ presence: "muted", phase: "Muted" })

        // Handled, then the action it asked for: awake, with the confirm tick.
        yield* h.feedback.clear
        yield* h.gateway.setSttResults(heard("Nova, approve George"))
        yield* utter(h)
        yield* h.gateway.emitEvent({ _tag: "ActionExecuted", receipt })
        yield* flush
        const snap = yield* session.snapshot
        expect(snap).toMatchObject({ muted: false, presence: "live", phase: "Listening" })
        expect(snap.caption).toBe("Approved George's migration")
        expect(yield* cueTags(h)).toEqual(["ActionConfirmTick"])
        expect(ofTag(yield* h.gateway.calls, "SetPresence").map((c) => c.presence)).toEqual(["live", "muted", "live"])
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a tap or the hotkey wakes it; the hard mute stays a tap's, and voice neither quiets nor wakes it", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "focus" })
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "muted" })
        yield* flush
        // A tap while quiet wakes to focus, with the tick, and opens the window.
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        let snap = yield* session.snapshot
        expect(snap).toMatchObject({ muted: false, presence: "focus", phase: "Listening", caption: "" })
        expect(yield* cueTags(h)).toEqual(["BargeInSnap", "PressToTalkTick"])
        // Every gateway hears the wake (it clears what they kept for the conversation).
        expect(ofTag(yield* h.gateway.calls, "SetPresence").map((c) => c.presence)).toEqual([
          "live",
          "focus",
          "muted",
          "focus"
        ])
        yield* TestClock.adjust("500 millis")
        yield* utter(h)
        expect(ofTag(yield* h.gateway.calls, "OpenMic").at(-1)!.attention).toEqual({ personal: "followUp", work: "ambient" })

        // The next tap is the hard mute: the microphone really goes off.
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        snap = yield* session.snapshot
        expect(snap).toMatchObject({ muted: true, presence: "muted", phase: "Muted", caption: "Muted" })
        expect((yield* h.audio.state).captureStopped).toBe(1)
        expect((yield* h.hotkey.menuBarUpdates).at(-1)).toMatchObject({ status: "Muted", handsFree: false })
        expect((yield* h.liveActivity.updates).at(-1)).toMatchObject({ phase: "Muted", quiet: false, status: null })
        // Voice can neither quiet nor wake a hard mute.
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "muted" })
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "live" })
        yield* flush
        expect((yield* session.snapshot).muted).toBe(true)
        yield* h.hotkey.emit(HotkeyEvent.ToggleMute)
        yield* flush
        snap = yield* session.snapshot
        expect(snap).toMatchObject({ muted: false, presence: "live", phase: "Listening" })
        expect((yield* h.audio.state).captureStarted).toBe(2)

        // The hotkey wakes from quiet too, and so does a voice request for live or focus.
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "muted" })
        yield* flush
        yield* h.hotkey.emit(HotkeyEvent.ToggleMute)
        yield* flush
        expect(yield* session.snapshot).toMatchObject({ muted: false, presence: "live" })
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "muted" })
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "focus" })
        yield* flush
        expect(yield* session.snapshot).toMatchObject({ muted: false, presence: "focus", phase: "Listening" })
        expect((yield* h.audio.state).captureStopped).toBe(1)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("saving settings keeps quiet, and what the gateways are told is still muted", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.setConnected({ personalConnected: true, workConnected: false })
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "muted" })
        yield* flush
        yield* h.gateway.clearCalls
        yield* session.reset("live")
        yield* flush
        expect(yield* session.snapshot).toMatchObject({ muted: false, presence: "muted", caption: QUIET_CAPTION })
        expect(ofTag(yield* h.gateway.calls, "SetPresence").map((c) => c.presence)).toEqual(["muted"])
        expect((yield* h.audio.state).captureStopped).toBe(0)
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

describe("views by voice", () => {
  it.effect("asking for the transcript brings the Mac window forward; going back to the orb does not", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "ViewRequested", view: "transcript" })
        yield* flush
        expect(yield* h.hotkey.windowOpens).toBe(1)
        yield* h.gateway.emitEvent({ _tag: "ViewRequested", view: "main" })
        yield* flush
        expect(yield* h.hotkey.windowOpens).toBe(1)
        // Nothing else changes: the microphone and the presence go on.
        expect(yield* session.snapshot).toMatchObject({ phase: "Listening", presence: "live", muted: false })
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

describe("session reset", () => {
  it.effect("saving gateway settings keeps the user muted; a first pairing starts live", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.gateway.setConnected({ personalConnected: true, workConnected: false })
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "PresenceRequested", presence: "focus" })
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        yield* h.gateway.clearCalls
        // Settings saved: the live session starts over, still muted.
        yield* session.reset("live")
        yield* flush
        let snap = yield* session.snapshot
        expect(snap.phase).toBe("Muted")
        expect(snap.presence).toBe("muted")
        expect((yield* h.audio.state).captureStarted).toBe(1)
        expect(ofTag(yield* h.gateway.calls, "SetPresence").map((c) => c.presence)).toEqual(["muted"])
        // Unmuting returns to the mode from before the mute.
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        expect((yield* session.snapshot).presence).toBe("focus")

        // Muted with no gateway, then a first pairing: it starts live.
        yield* session.reset("none")
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        expect((yield* session.snapshot).muted).toBe(true)
        yield* session.reset("live")
        yield* flush
        snap = yield* session.snapshot
        expect(snap.muted).toBe(false)
        expect(snap.presence).toBe("live")
        expect(snap.phase).toBe("Listening")
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

describe("playback across gateways", () => {
  it.effect("an utterance from the other gateway waits its turn, with its audio; one from the same gateway replaces", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent(hostLine("utt-host", "personal"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-host", chunk: playbackChunk(0, 200) })
        yield* h.gateway.emitEvent(agentLine("utt-george", { environment: "work" }))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-george", chunk: playbackChunk(1, 300) })
        yield* h.gateway.emitEvent({ _tag: "UtteranceEnded", utteranceId: "utt-george" })
        yield* flush
        expect((yield* session.snapshot).phase).toBe("HostSpeaking")
        expect((yield* h.audio.state).playedChunks.map((c) => c.seq)).toEqual([0])

        yield* h.gateway.emitEvent({ _tag: "UtteranceEnded", utteranceId: "utt-host" })
        yield* flush
        yield* TestClock.adjust("200 millis")
        yield* h.audio.emitPlaybackEnded("drained")
        yield* flush
        const snap = yield* session.snapshot
        expect(snap.phase).toBe("AgentSpeaking")
        expect(snap.caption).toBe("The migration is ready.")
        expect((yield* h.audio.state).playedChunks.map((c) => c.seq)).toEqual([0, 1])
        expect((yield* h.audio.state).playbackStopped).toBe(0)

        // The same gateway's next utterance replaces the one playing.
        yield* h.gateway.emitEvent(agentLine("utt-george-2", { environment: "work", text: "Actually, wait." }))
        yield* flush
        expect((yield* h.audio.state).playbackStopped).toBe(1)
        expect((yield* session.snapshot).caption).toBe("Actually, wait.")
        // Late audio of the replaced one is dropped.
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-george", chunk: playbackChunk(9, 100) })
        yield* flush
        expect((yield* h.audio.state).playedChunks.map((c) => c.seq)).toEqual([0, 1])
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("the fallback timer ends an utterance native never reports as played", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent(hostLine("utt-1"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-1", chunk: playbackChunk(0, 1000) })
        yield* h.gateway.emitEvent({ _tag: "UtteranceEnded", utteranceId: "utt-1" })
        yield* flush
        // A drain from before this audio doesn't count.
        yield* h.audio.emitPlaybackEnded("drained")
        yield* flush
        expect((yield* session.snapshot).phase).toBe("HostSpeaking")
        yield* TestClock.adjust("3100 millis")
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("speech whose end never comes ends a while after its last audio", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent(hostLine("utt-1"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-1", chunk: playbackChunk(0, 1000) })
        yield* flush
        // More audio may still come for a while.
        yield* TestClock.adjust("6 seconds")
        yield* flush
        expect((yield* session.snapshot).phase).toBe("HostSpeaking")
        yield* TestClock.adjust("4 seconds")
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a gateway that goes down while it speaks stops speaking; the other's speech plays, and utterances are not its follow-ups", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.setConnected({ personalConnected: true, workConnected: true })
        yield* flush
        yield* h.gateway.emitEvent(agentLine("utt-george", { environment: "work" }))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-george", chunk: playbackChunk(0, 2000) })
        yield* h.gateway.emitEvent(agentLine("utt-george-next", { environment: "work", unprompted: true, text: "Also." }))
        yield* h.gateway.emitEvent(hostLine("utt-host", "personal"))
        yield* h.gateway.emitEvent({ _tag: "UtteranceAudio", utteranceId: "utt-host", chunk: playbackChunk(1, 200) })
        yield* flush
        expect((yield* session.snapshot).phase).toBe("AgentSpeaking")

        // Work drops mid-utterance: its speech stops, its queued line goes, Personal's plays.
        yield* h.gateway.setConnected({ personalConnected: true, workConnected: false })
        yield* flush
        let snap = yield* session.snapshot
        expect((yield* h.audio.state).playbackStopped).toBe(1)
        expect(snap.phase).toBe("HostSpeaking")
        expect(snap.caption).toBe("Everyone is busy.")
        yield* playOut(h, "utt-host")
        snap = yield* session.snapshot
        expect(snap.phase).toBe("Listening")
        yield* TestClock.adjust("1 second")
        yield* utter(h)
        expect(ofTag(yield* h.gateway.calls, "OpenMic")[0]!.attention).toEqual({ personal: "followUp", work: "ambient" })
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("unprompted speech never cuts anything off and gets a soft cue, unless a chime just played", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent(agentLine("utt-reply", { environment: "work" }))
        yield* h.gateway.emitEvent(agentLine("utt-news", { environment: "work", unprompted: true, text: "George here." }))
        yield* flush
        expect((yield* session.snapshot).caption).toBe("The migration is ready.")
        expect((yield* h.audio.state).playbackStopped).toBe(0)
        expect(yield* h.feedback.cues).toEqual([])
        yield* playOut(h, "utt-reply")
        expect((yield* session.snapshot).caption).toBe("George here.")
        expect(yield* cueTags(h)).toEqual(["ActionConfirmTick"])
        yield* playOut(h, "utt-news")

        // A waiting chime already said "an agent wants you": no second cue.
        yield* h.feedback.clear
        yield* h.gateway.emitEvent({ _tag: "AgentWaiting", agent: waitingGeorge, chime: "work", spokenPrompt: "?" })
        yield* h.gateway.emitEvent(agentLine("utt-ask", { unprompted: true, text: "George needs you." }))
        yield* flush
        expect(yield* cueTags(h)).toEqual(["WaitingChime"])
        expect((yield* session.snapshot).needsYouAgentId).toBe(GEORGE)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("keeps at most four utterances waiting, dropping the oldest", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent(hostLine("utt-0", "personal"))
        for (let i = 1; i <= 6; i++) {
          yield* h.gateway.emitEvent(agentLine(`utt-${i}`, { environment: "work", unprompted: true, text: `line ${i}` }))
        }
        yield* flush
        const played: Array<string> = []
        for (const id of ["utt-0", "utt-3", "utt-4", "utt-5", "utt-6"]) {
          played.push((yield* session.snapshot).caption)
          yield* playOut(h, id)
        }
        expect(played).toEqual(["Everyone is busy.", "line 3", "line 4", "line 5", "line 6"])
        expect((yield* session.snapshot).phase).toBe("Listening")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("an action passes by in the caption with the confirm tick, once", () =>
    Effect.gen(function*() {
      const h = yield* harness
      const receipt = new ActionReceipt({
        id: "rcpt-1",
        kind: "approved",
        summary: "Approved George's migration",
        heardText: "approve",
        agentId: GEORGE,
        agentName: "George",
        environment: "work",
        timestampMs: 1
      })
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.emitEvent({ _tag: "ActionExecuted", receipt })
        yield* h.gateway.emitEvent({ _tag: "ActionExecuted", receipt })
        yield* flush
        expect((yield* session.snapshot).caption).toBe("Approved George's migration")
        expect(yield* cueTags(h)).toEqual(["ActionConfirmTick"])
        yield* TestClock.adjust("5 seconds")
        yield* flush
        expect((yield* session.snapshot).caption).toBe("")
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})

describe("capture resilience", () => {
  it.effect("restarts a capture the system ended (a phone call)", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* TestClock.adjust("5 seconds")
        yield* h.audio.emitChunk(micChunk(0, 0, true))
        yield* flush
        expect((yield* h.audio.state).captureStarted).toBe(2)
        expect((yield* session.snapshot).phase).toBe("Listening")
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a lost microphone retries by itself (2 s, 4 s, 8 s, then every 30 s) and carries on with no tap", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* TestClock.adjust("5 seconds")
        yield* h.audio.failCapture(captureError)
        // The system ends the capture; the restart is refused (iOS in the background).
        yield* h.audio.emitChunk(micChunk(0, 0, true))
        yield* flush
        let snap = yield* session.snapshot
        expect(snap).toMatchObject({ phase: "Muted", muted: false, presence: "live", caption: MIC_RETRYING_CAPTION })
        expect((yield* h.audio.state).captureStopped).toBe(0)
        expect(ofTag(yield* h.gateway.calls, "SetPresence").map((c) => c.presence)).toEqual(["live"])
        expect((yield* h.hotkey.menuBarUpdates).at(-1)).toMatchObject({ status: "Reconnecting" })
        expect((yield* h.liveActivity.updates).at(-1)).toMatchObject({ phase: "Muted", status: MIC_RETRYING_CAPTION })
        const attempts = Effect.map(h.audio.state, (s) => s.captureAttempts)
        const lostAt = yield* attempts
        expect(lostAt).toBe(2)

        const expectAttemptsAt = (before: Duration.Input, after: Duration.Input, n: number) =>
          Effect.gen(function*() {
            yield* TestClock.adjust(before)
            yield* flush
            expect(yield* attempts).toBe(lostAt + n - 1)
            yield* TestClock.adjust(after)
            yield* flush
            expect(yield* attempts).toBe(lostAt + n)
          })
        yield* expectAttemptsAt("1900 millis", "200 millis", 1) // ~2 s
        yield* expectAttemptsAt("3800 millis", "300 millis", 2) // ~6 s
        yield* expectAttemptsAt("7700 millis", "300 millis", 3) // ~14 s
        yield* expectAttemptsAt("29700 millis", "300 millis", 4) // ~44 s
        yield* expectAttemptsAt("29700 millis", "300 millis", 5) // ~74 s
        expect((yield* session.snapshot).caption).toBe(MIC_RETRYING_CAPTION)

        // The next try works and audio flows: listening again, no tap, nothing said about it.
        yield* h.audio.failCapture(null)
        yield* TestClock.adjust("30 seconds")
        yield* flush
        expect((yield* h.audio.state).captureStarted).toBe(2)
        yield* h.audio.emitChunk(micChunk(1, 0))
        yield* flush
        snap = yield* session.snapshot
        expect(snap).toMatchObject({ phase: "Listening", muted: false, presence: "live", caption: "" })
        expect((yield* h.hotkey.menuBarUpdates).at(-1)).toMatchObject({ status: "Listening" })
        const recovered = yield* attempts
        yield* TestClock.adjust("2 minutes")
        yield* flush
        expect(yield* attempts).toBe(recovered)
        yield* utter(h)
        expect(ofTag(yield* h.gateway.calls, "OpenMic")).toHaveLength(1)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("still lost after 30 s, it says so once in the orchestrator's voice, with no follow-up window after", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* TestClock.adjust("5 seconds")
        yield* h.audio.failCapture(captureError)
        yield* h.audio.emitChunk(micChunk(0, 0, true))
        yield* flush
        yield* TestClock.adjust("29 seconds")
        yield* flush
        expect(ofTag(yield* h.gateway.calls, "Speak")).toHaveLength(0)
        yield* TestClock.adjust("1 second")
        yield* flush
        expect(ofTag(yield* h.gateway.calls, "Speak")).toEqual([
          { _tag: "Speak", environment: "personal", voice: HOST_PERSONA.kokoroVoice, lang: HOST_PERSONA.lang, text: MIC_LOST_NOTICE }
        ])
        let snap = yield* session.snapshot
        expect(snap.phase).toBe("HostSpeaking")
        expect(snap.caption).toBe(MIC_LOST_NOTICE)
        expect(snap.activeSpeaker.name).toBe(HOST_PERSONA.name)
        // Played like any unprompted line: the soft cue, then its audio.
        expect(yield* cueTags(h)).toEqual(["ActionConfirmTick"])
        expect((yield* h.audio.state).playedChunks).toHaveLength(1)
        // Not a line of the conversation.
        expect(snap.transcript).toEqual([])
        yield* TestClock.adjust("200 millis")
        yield* h.audio.emitPlaybackEnded("drained")
        yield* flush
        expect((yield* session.snapshot).caption).toBe(MIC_RETRYING_CAPTION)

        // Said once: not again however long it stays lost.
        yield* TestClock.adjust("3 minutes")
        yield* flush
        expect(ofTag(yield* h.gateway.calls, "Speak")).toHaveLength(1)

        // It comes back: what the user says next is not a follow-up to the notice.
        yield* h.audio.failCapture(null)
        yield* h.audio.emitChunk(micChunk(1, 0))
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")
        yield* utter(h)
        expect(ofTag(yield* h.gateway.calls, "OpenMic")[0]!.attention).toEqual({ personal: "ambient", work: "ambient" })

        // Lost again (it won't stay on), and still lost 30 s later: said again.
        yield* TestClock.adjust("1 second")
        yield* h.audio.failCapture(captureError)
        yield* h.audio.emitChunk(micChunk(2, 0, true))
        yield* flush
        snap = yield* session.snapshot
        expect(snap.caption).toBe(MIC_RETRYING_CAPTION)
        yield* TestClock.adjust("30 seconds")
        yield* flush
        expect(ofTag(yield* h.gateway.calls, "Speak")).toHaveLength(2)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("back in the foreground, a lost microphone is tried at once; a tap does the same", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* TestClock.adjust("5 seconds")
        yield* h.audio.failCapture(captureError)
        yield* h.audio.emitChunk(micChunk(0, 0, true))
        yield* flush
        const attempts = Effect.map(h.audio.state, (s) => s.captureAttempts)
        const lostAt = yield* attempts
        yield* session.send(VoiceEvent.ForegroundChanged({ active: false }))
        yield* session.send(VoiceEvent.ForegroundChanged({ active: true }))
        yield* flush
        expect(yield* attempts).toBe(lostAt + 1)
        // A tap tries again rather than muting.
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        expect(yield* attempts).toBe(lostAt + 2)
        expect((yield* session.snapshot).muted).toBe(false)
        yield* h.audio.failCapture(null)
        yield* session.send(VoiceEvent.ToggledMute)
        yield* h.audio.emitChunk(micChunk(1, 0))
        yield* flush
        expect((yield* session.snapshot).phase).toBe("Listening")
        expect(yield* cueTags(h)).toEqual([])
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a denied microphone is not retried on a timer: it says where to turn it on, once", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* h.audio.failCapture(deniedError)
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        // Said at once: no amount of waiting fixes a permission.
        expect(ofTag(yield* h.gateway.calls, "Speak").map((c) => c.text)).toEqual([MIC_DENIED_NOTICE])
        expect((yield* session.snapshot).caption).toBe(MIC_DENIED_NOTICE)
        yield* TestClock.adjust("3 seconds")
        yield* flush
        let snap = yield* session.snapshot
        expect(snap).toMatchObject({ phase: "Muted", muted: false, presence: "live", caption: MIC_DENIED_CAPTION })
        expect(snap.caption).toBe("Microphone is off in Settings")
        const attempts = Effect.map(h.audio.state, (s) => s.captureAttempts)
        expect(yield* attempts).toBe(1)
        yield* TestClock.adjust("3 minutes")
        yield* flush
        expect(yield* attempts).toBe(1)
        expect(ofTag(yield* h.gateway.calls, "Speak")).toHaveLength(1)

        // A tap, or coming back from Settings, tries once more; still denied, nothing more is said.
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        expect(yield* attempts).toBe(2)
        yield* session.send(VoiceEvent.ForegroundChanged({ active: true }))
        yield* flush
        expect(yield* attempts).toBe(3)
        expect(ofTag(yield* h.gateway.calls, "Speak")).toHaveLength(1)

        yield* h.audio.failCapture(null)
        yield* session.send(VoiceEvent.ToggledMute)
        yield* h.audio.emitChunk(micChunk(1, 0))
        yield* flush
        snap = yield* session.snapshot
        expect(snap.phase).toBe("Listening")
        expect((yield* h.audio.state).captureStarted).toBe(1)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("a hard mute stops the retries; unmuting starts the microphone afresh", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* TestClock.adjust("5 seconds")
        yield* h.audio.failCapture(captureError)
        yield* h.audio.emitChunk(micChunk(0, 0, true))
        yield* flush
        // While lost a tap retries, so the hotkey's menu switch is the way to mute.
        yield* h.hotkey.emit(HotkeyEvent.SetLive(false))
        yield* flush
        expect(yield* session.snapshot).toMatchObject({ muted: true, caption: "Muted" })
        const attempts = Effect.map(h.audio.state, (s) => s.captureAttempts)
        const mutedAt = yield* attempts
        yield* TestClock.adjust("2 minutes")
        yield* flush
        expect(yield* attempts).toBe(mutedAt)
        expect(ofTag(yield* h.gateway.calls, "Speak")).toHaveLength(0)
        yield* h.audio.failCapture(null)
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        expect(yield* session.snapshot).toMatchObject({ muted: false, phase: "Listening" })
        expect((yield* h.audio.state).captureStarted).toBe(2)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("the background keeps the microphone; the foreground resyncs and makes sure it runs", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* session.send(VoiceEvent.ForegroundChanged({ active: false }))
        yield* flush
        expect((yield* h.audio.state).captureStopped).toBe(0)
        expect((yield* session.snapshot).phase).toBe("Listening")
        yield* session.send(VoiceEvent.ForegroundChanged({ active: true }))
        yield* flush
        expect(ofTag(yield* h.gateway.calls, "Resync")).toHaveLength(1)
        expect((yield* h.audio.state).captureStarted).toBe(2)
      }).pipe(Effect.provide(h.sessionLayer))
    }))

  it.effect("losing the gateways keeps the microphone running but sends nothing; getting one back listens again", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* flush
        yield* h.gateway.setConnected({ personalConnected: false, workConnected: false })
        yield* flush
        let snap = yield* session.snapshot
        expect(snap.phase).toBe("Offline")
        expect(snap.caption).toBe("Not connected")
        // In the background iOS won't start recording again: the microphone stays on.
        expect((yield* h.audio.state).captureStopped).toBe(0)
        yield* utter(h)
        expect(ofTag(yield* h.gateway.calls, "OpenMic")).toHaveLength(0)
        yield* h.gateway.setConnected({ personalConnected: false, workConnected: true })
        yield* flush
        snap = yield* session.snapshot
        expect(snap.phase).toBe("Listening")
        expect((yield* h.audio.state).captureStarted).toBe(1)
        // With only Work connected, unmuting opens Work's window.
        yield* session.send(VoiceEvent.ToggledMute)
        yield* session.send(VoiceEvent.ToggledMute)
        yield* flush
        yield* TestClock.adjust("500 millis")
        yield* utter(h)
        expect(ofTag(yield* h.gateway.calls, "OpenMic")[0]!.attention).toEqual({ personal: "ambient", work: "followUp" })
      }).pipe(Effect.provide(h.sessionLayer))
    }))
})
