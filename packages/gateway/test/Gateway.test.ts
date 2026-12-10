import { describe, expect, it } from "@effect/vitest"
import { AgentId, AudioChunk, type GatewayEvent, SessionId } from "@swa/protocol"
import { Effect, Fiber, Layer, Stream } from "effect"
import { GatewayConfig } from "../src/config/GatewayConfig.ts"
import { GatewayHub, GatewayHubLive } from "../src/rpc/GatewayHub.ts"
import { FakeSttLive, pcm16ToWav } from "../src/speech/Stt.ts"
import { FakeTtsLive } from "../src/speech/Tts.ts"
import { HostRouterLive } from "../src/t3/HostRouter.ts"
import { FakeT3ClientLayer } from "../src/t3/T3Client.ts"

const testSettings = {
  environment: "work" as const,
  port: 8788,
  dbPath: ":memory:",
  trace: "off" as const,
  otlpEndpoint: "http://127.0.0.1:4318/v1/traces",
  t3Origin: "http://127.0.0.1:3773",
  t3McpTokenFile: "/nonexistent",
  t3WsBearerFile: "/nonexistent",
  t3HostProjectId: undefined,
  t3HostThreadId: undefined,
  hexBin: "/nonexistent",
  hexModel: "parakeet_unified_en",
  hexLanguage: "en",
  kokoroPython: "/nonexistent",
  kokoroModelDir: "/nonexistent",
  hearTimeoutSeconds: 30,
  demoMode: true
}

const makeTestLayer = (transcript = "What's George up to?") =>
  GatewayHubLive.pipe(
    Layer.provideMerge(
      HostRouterLive({
        environment: "work",
        hostProjectId: undefined,
        hostThreadId: undefined,
        demoMode: true
      })
    ),
    Layer.provideMerge(FakeT3ClientLayer("work")),
    Layer.provideMerge(FakeSttLive(() => transcript)),
    Layer.provideMerge(FakeTtsLive),
    Layer.provideMerge(GatewayConfig.layer(testSettings))
  )

describe("pcm16ToWav", () => {
  it("writes a valid 44-byte RIFF/WAVE header around 16kHz mono PCM", () => {
    const pcm = new Uint8Array(3200)
    const wav = pcm16ToWav(pcm, 16_000, 1)
    expect(wav.byteLength).toBe(3244)
    expect(new TextDecoder().decode(wav.slice(0, 4))).toBe("RIFF")
    expect(new TextDecoder().decode(wav.slice(8, 12))).toBe("WAVE")
    expect(new DataView(wav.buffer).getUint32(24, true)).toBe(16_000)
  })
})

describe("GatewayHub", () => {
  it.effect("runs OpenMic -> PushAudio -> CloseMic -> Hex STT -> HostRouter -> Kokoro TTS events", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const collected: Array<GatewayEvent> = []

      const listener = yield* Effect.forkScoped(
        hub.events.pipe(
          Stream.takeUntil((e) => e._tag === "UtteranceEnded"),
          Stream.runForEach((e) =>
            Effect.sync(() => {
              collected.push(e)
            })
          )
        )
      )
      yield* Effect.yieldNow

      const sessionId = SessionId.make("sess-1")
      const sttStream = yield* hub.openMic({ sessionId, focusAgentId: null, handsFree: false })
      const sttFiber = yield* Effect.forkScoped(Stream.runCollect(sttStream))

      yield* hub.pushAudio(
        sessionId,
        new AudioChunk({
          seq: 0,
          pcm16: new Uint8Array(6400),
          sampleRate: 16_000,
          final: true
        })
      )
      yield* hub.closeMic(sessionId)

      const sttResults = yield* Fiber.join(sttFiber)
      yield* Fiber.join(listener)

      expect(sttResults[0]?.text).toBe("What's George up to?")
      expect(collected.some((e) => e._tag === "HostThinking")).toBe(true)
      const started = collected.find((e) => e._tag === "UtteranceStarted")
      expect(started?._tag).toBe("UtteranceStarted")
      if (started && started._tag === "UtteranceStarted") {
        expect(started.agentName).toBe("George")
        expect(started.movement.id).toBe("george-heavy")
        expect(started.canExpandMore).toBe(true)
      }
      expect(collected.some((e) => e._tag === "UtteranceAudio")).toBe(true)
      expect(collected.some((e) => e._tag === "UtteranceEnded")).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )

  it.effect("supports silent-tap RequestMore and barge-in Interrupt", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      yield* hub.hearWaiting(AgentId.make("thread-george"))
      const moreOk = yield* hub.requestMore(AgentId.make("thread-george"))
      expect(moreOk).toBe(true)

      const cut = yield* hub.interruptActive({
        agentId: AgentId.make("thread-michael"),
        interruptThread: true
      })
      expect(cut.interrupted).toBe(true)
      expect(cut.receipt?.kind).toBe("interrupted")
      expect(cut.receipt?.agentName).toBe("Michael")
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )
})
