import { describe, expect, it } from "@effect/vitest"
import { Agent, AgentId, AudioChunk, type GatewayEvent, HOST_PERSONA, personaById, SttResult } from "@swa/protocol"
import { Effect, Fiber, Layer } from "effect"
import { VoiceSession } from "../src/machine/VoiceMachine.ts"
import { AudioBridge } from "../src/services/AudioBridge.ts"
import { type E2ETiming, E2EReporter, PlaybackProbe, runE2E } from "../src/services/E2EDriver.ts"
import { FeedbackService } from "../src/services/FeedbackService.ts"
import { GatewayClient } from "../src/services/GatewayClient.ts"
import { GatewaySettings } from "../src/services/GatewaySettings.ts"
import { GlobalHotkeyService } from "../src/services/GlobalHotkeyService.ts"
import { LiveActivityService } from "../src/services/LiveActivityService.ts"

const E2E_URL = "ws://127.0.0.1:18931/rpc?token=e2e-secret-token-000000001"

const FAST: E2ETiming = {
  screenshotPause: "10 millis",
  connectTimeout: "2 seconds",
  stepTimeout: "4 seconds"
}

const puck = personaById("puck")!
const PUCK = AgentId.make("thread-puck")
const puckAgent = new Agent({
  id: PUCK,
  projectId: "proj-personal",
  projectName: "Personal",
  title: "Home dashboard tiles",
  environment: "personal",
  persona: puck,
  status: "done",
  pending: null,
  hasMoreDetail: false,
  updatedAtMs: 1
})

const hostLine = (utteranceId: string): GatewayEvent => ({
  _tag: "UtteranceStarted",
  utteranceId,
  speaker: "host",
  agentId: null,
  agentName: HOST_PERSONA.name,
  threadTitle: "Status",
  environment: "personal",
  colorHex: HOST_PERSONA.colorHex,
  accentHex: HOST_PERSONA.accentHex,
  movement: puck.movement,
  text: "Puck is done.",
  canExpandMore: false,
  attachments: []
})

/** 20 ms of 16 kHz microphone audio at a fixed amplitude. */
const micChunk = (seq: number, amplitude: number) => {
  const pcm16 = new Uint8Array(640)
  for (let i = 0; i < 320; i++) {
    const v = (i % 2 === 0 ? amplitude : -amplitude) & 0xffff
    pcm16[2 * i] = v & 0xff
    pcm16[2 * i + 1] = v >> 8
  }
  return new AudioChunk({ seq, pcm16, sampleRate: 16_000, final: false })
}

/** Polls on the real clock until `check` holds. */
const until = <E, R>(check: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function*() {
    while (!(yield* check)) yield* Effect.sleep("10 millis")
  }).pipe(Effect.timeout("5 seconds"))

const harness = Effect.gen(function*() {
  const audio = yield* AudioBridge.makeFake()
  const gateway = yield* GatewayClient.makeFake()
  const reporter = yield* E2EReporter.makeFake
  const settings = yield* GatewaySettings.makeFake({ mode: "live" })
  const platform = Layer.mergeAll(
    PlaybackProbe.wrap(audio.layer),
    FeedbackService.layerFake,
    LiveActivityService.layerFake,
    GlobalHotkeyService.layerFake,
    gateway.layer
  )
  const layer = Layer.mergeAll(reporter.layer, settings.layer).pipe(
    Layer.provideMerge(VoiceSession.layerLive.pipe(Layer.provideMerge(platform)))
  )
  return { audio, gateway, reporter, layer }
})

describe("end-to-end driver", () => {
  it.live("reports the connection, the agents, the voice turn and its playback", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        yield* h.gateway.setSttResults([new SttResult({ text: "Nova, how is everyone doing?", partial: false, durationMs: 5 })])
        const driver = yield* Effect.forkChild(runE2E({ gatewayUrl: E2E_URL, talk: true }, FAST))

        yield* Effect.sleep("20 millis")
        yield* h.gateway.setConnected({ personalConnected: true, workConnected: false })
        yield* h.gateway.emitEvent({ _tag: "AgentsSnapshot", environment: "personal", agents: [puckAgent] })

        // The driver held the app muted until its agents showed; unmuting starts capture.
        // Native plays the test clip once capture starts, then silence: the endpointer
        // closes the utterance by itself.
        yield* until(Effect.map(h.reporter.lines, (lines) => lines.some((l) => l.startsWith("PASS listening"))))
        expect((yield* h.audio.state).captureStarted).toBeGreaterThan(0)
        // Unmuting plays a cue, and the microphone ignores audio for a moment after one;
        // native leads the clip with a second of silence for the same reason.
        yield* Effect.sleep("500 millis")
        for (let seq = 1; seq <= 20; seq++) yield* h.audio.emitChunk(micChunk(seq, 3_000))
        for (let seq = 21; seq <= 80; seq++) yield* h.audio.emitChunk(micChunk(seq, 0))
        yield* until(Effect.map(h.gateway.calls, (calls) => calls.some((c) => c._tag === "CloseMic")))
        yield* Effect.sleep("50 millis")

        // The gateway's spoken reply, then native says it played out.
        yield* h.gateway.emitEvent(hostLine("utt-1"))
        yield* h.gateway.emitEvent({
          _tag: "UtteranceAudio",
          utteranceId: "utt-1",
          chunk: new AudioChunk({ seq: 0, pcm16: new Uint8Array(4_800), sampleRate: 24_000, final: true })
        })
        yield* h.gateway.emitEvent({ _tag: "UtteranceEnded", utteranceId: "utt-1" })
        yield* Effect.sleep("50 millis")
        yield* h.audio.emitPlaybackEnded("drained")

        yield* Fiber.join(driver)
        const lines = yield* h.reporter.lines
        expect(lines[0]).toBe("START talk=true gateway=ws://127.0.0.1:18931/rpc?token=••••••")
        expect(lines.filter((l) => l.startsWith("FAIL"))).toEqual([])
        expect(lines.filter((l) => l.startsWith("PASS")).map((l) => l.split(":")[0])).toEqual([
          "PASS live mode",
          "PASS connected",
          "PASS agents",
          "PASS listening",
          "PASS heard",
          "PASS reply",
          "PASS reply audio",
          "PASS settled"
        ])
        expect(lines).toContain("PASS agents: 1: Puck (Home dashboard tiles, done)")
        expect(lines).toContain("PASS heard: Thinking: \"“Nova, how is everyone doing?”\"")
        expect(lines).toContain("PASS reply: Nova (HostSpeaking): \"Puck is done.\"")
        expect(lines).toContain("PASS reply audio: 4800 bytes in 1 chunk(s) handed to native playback")
        expect(lines.at(-1)).toBe("DONE")
        // The audio really went to the (fake) native bridge.
        expect((yield* h.audio.state).playedChunks).toEqual([{ seq: 0, sampleRate: 24_000, byteLength: 4_800 }])
      }).pipe(Effect.provide(h.layer))
    }))

  it.live("says why when the gateway never connects", () =>
    Effect.gen(function*() {
      const h = yield* harness
      yield* Effect.gen(function*() {
        yield* h.gateway.setStatus({
          personal: { _tag: "Failed", reason: "Token refused. Paste the pairing URL again", attempt: 3 },
          work: { _tag: "NotSet" }
        })
        yield* runE2E({ gatewayUrl: E2E_URL, talk: true }, { ...FAST, connectTimeout: "200 millis" })
        const lines = yield* h.reporter.lines
        expect(lines).toContain("FAIL connected: Failed (attempt 3): Token refused. Paste the pairing URL again")
        expect(lines.at(-1)).toBe("DONE")
      }).pipe(Effect.provide(h.layer))
    }))
})
