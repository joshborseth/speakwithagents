import { describe, expect, it } from "@effect/vitest"
import { AgentId, ALL_AGENT_PERSONAS, AudioChunk, type GatewayEvent, SessionId } from "@swa/protocol"
import { Effect, Fiber, Layer, Stream } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { assignPersonas } from "../src/agents/PersonaRegistry.ts"
import { selectAgentThreads } from "../src/agents/AgentView.ts"
import { GatewayAuthMiddleware, pairingUrl, tokenFromRequest, tokenMatches } from "../src/auth/GatewayToken.ts"
import { GatewayConfig } from "../src/config/GatewayConfig.ts"
import { GatewayHub, GatewayHubLive } from "../src/rpc/GatewayHub.ts"
import { FakeSttLive, pcm16ToWav } from "../src/speech/Stt.ts"
import { FakeTtsLive } from "../src/speech/Tts.ts"
import type { T3ThreadSummary } from "../src/t3/T3Client.ts"
import { hostOptions, Recorder, recordingT3Layer, routerLayer, testSettings } from "./helpers.ts"

const makeTestLayer = (transcript = "What's George up to?", recorder?: Recorder) =>
  GatewayHubLive.pipe(
    Layer.provideMerge(
      routerLayer(
        hostOptions({ demoMode: recorder === undefined }),
        recorder ? recordingT3Layer(recorder) : undefined
      )
    ),
    Layer.provideMerge(FakeSttLive(() => transcript)),
    Layer.provideMerge(FakeTtsLive),
    Layer.provideMerge(GatewayConfig.layer(testSettings))
  )

const collectUntil = (hub: GatewayHub["Service"], stop: (e: GatewayEvent) => boolean, into: Array<GatewayEvent>) =>
  Effect.forkScoped(
    hub.events.pipe(
      Stream.takeUntil(stop),
      Stream.runForEach((e) => Effect.sync(() => void into.push(e)))
    )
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
      const listener = yield* collectUntil(hub, (e) => e._tag === "UtteranceEnded", collected)
      yield* Effect.yieldNow

      const sessionId = SessionId.make("sess-1")
      const sttStream = yield* hub.openMic({ sessionId, focusAgentId: null, handsFree: false })
      const sttFiber = yield* Effect.forkScoped(Stream.runCollect(sttStream))

      yield* hub.pushAudio(
        sessionId,
        new AudioChunk({ seq: 0, pcm16: new Uint8Array(6400), sampleRate: 16_000, final: true })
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

      const cut = yield* hub.interruptActive({ agentId: AgentId.make("thread-michael"), interruptThread: true })
      expect(cut.interrupted).toBe(true)
      expect(cut.receipt?.kind).toBe("interrupted")
      expect(cut.receipt?.agentName).toBe("Michael")
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )

  it.effect("speaks a focused agent's reply in its own voice when its run settles", () => {
    const recorder = new Recorder()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const collected: Array<GatewayEvent> = []
      const listener = yield* collectUntil(
        hub,
        (e) => e._tag === "UtteranceStarted" && e.speaker === "agent",
        collected
      )
      yield* Effect.yieldNow
      const res = yield* hub.handleSpokenText({
        text: "Double check the retry headers",
        focusAgentId: AgentId.make("thread-michael")
      })
      expect(res.receipt?.agentId).toBe("thread-michael")
      yield* Fiber.join(listener)

      // The fake T3 settles the run immediately; the hub must emit the update and speak it.
      const updated = collected.find((e) => e._tag === "AgentUpdated" && e.reason === "run_settled")
      expect(updated?._tag === "AgentUpdated" && updated.spokenSummary).toContain("Double check the retry headers")
      const spoken = collected.filter((e) => e._tag === "UtteranceStarted")
      expect(spoken.map((e) => e._tag === "UtteranceStarted" && e.speaker)).toEqual(["host", "agent"])
      const agentUtterance = spoken[1]
      if (agentUtterance?._tag === "UtteranceStarted") expect(agentUtterance.agentName).toBe("Michael")
      expect(recorder.launched).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer("unused", recorder)))
  })

  it.effect("announces a thread that starts waiting for the user", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const collected: Array<GatewayEvent> = []
      const listener = yield* collectUntil(hub, (e) => e._tag === "AgentWaiting", collected)
      yield* Effect.yieldNow
      yield* hub.handleMilestone({
        _tag: "NeedsInput",
        threadId: AgentId.make("thread-george"),
        requestId: "req-george-1",
        kind: "approval"
      })
      yield* Fiber.join(listener)
      expect(collected.map((e) => e._tag)).toEqual(["AgentUpdated", "AgentWaiting"])
      const waiting = collected[1]
      if (waiting?._tag === "AgentWaiting") {
        expect(waiting.agent.persona.name).toBe("George")
        expect(waiting.spokenPrompt).toContain("George")
      }
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )

  it.effect("lists agents with unique persona names", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const agents = yield* hub.listAgents()
      const names = agents.map((a) => a.persona.name)
      expect(new Set(names).size).toBe(names.length)
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )
})

describe("persona assignment", () => {
  const ids = Array.from({ length: 30 }, (_, i) => `thread-${i}`)

  it("gives every listed thread a distinct persona and caps at the pool size", () => {
    const { personas } = assignPersonas({ threadIds: ids, existing: [], pool: ALL_AGENT_PERSONAS, nowMs: 1 })
    expect(personas.size).toBe(ALL_AGENT_PERSONAS.length)
    const names = [...personas.values()].map((p) => p.name)
    expect(new Set(names).size).toBe(names.length)
    expect(new Set(ALL_AGENT_PERSONAS.map((p) => p.kokoroVoice)).size).toBe(ALL_AGENT_PERSONAS.length)
  })

  it("keeps a thread's persona across restarts (persisted rows)", () => {
    const first = assignPersonas({ threadIds: ids.slice(0, 10), existing: [], pool: ALL_AGENT_PERSONAS, nowMs: 1 })
    const second = assignPersonas({
      threadIds: [...ids.slice(5, 15)].reverse(),
      existing: first.rows,
      pool: ALL_AGENT_PERSONAS,
      nowMs: 2
    })
    for (const id of ids.slice(5, 10)) expect(second.personas.get(id)?.id).toBe(first.personas.get(id)?.id)
    const names = [...second.personas.values()].map((p) => p.name)
    expect(new Set(names).size).toBe(names.length)
  })

  it("resolves a clash inside one listing in favour of the older assignment", () => {
    const pool = ALL_AGENT_PERSONAS
    const existing = [
      { threadId: "a", personaId: "puck", assignedAtMs: 1, lastSeenAtMs: 1 },
      { threadId: "b", personaId: "puck", assignedAtMs: 5, lastSeenAtMs: 5 }
    ]
    const { personas } = assignPersonas({ threadIds: ["b", "a"], existing, pool, nowMs: 10 })
    expect(personas.get("a")?.id).toBe("puck")
    expect(personas.get("b")?.id).not.toBe("puck")
  })
})

describe("agent listing", () => {
  const base: T3ThreadSummary = {
    threadId: AgentId.make("t"),
    projectId: "p",
    projectName: "P",
    title: "T",
    status: "idle",
    pending: null,
    updatedAtMs: 0,
    settled: false,
    archived: false,
    parentThreadId: null
  }
  const now = 10 * 60 * 60 * 1000
  const t = (id: string, patch: Partial<T3ThreadSummary>): T3ThreadSummary => ({
    ...base,
    threadId: AgentId.make(id),
    ...patch
  })

  it("lists open and recent top-level threads, never children, archived ones or the Host", () => {
    const threads = [
      t("open", { updatedAtMs: now - 1 }),
      t("recent-settled", { settled: true, updatedAtMs: now - 60_000 }),
      t("old-settled", { settled: true, updatedAtMs: 0 }),
      t("child", { parentThreadId: "open" }),
      t("archived", { archived: true }),
      t("host", { projectId: "host-project" })
    ]
    const selected = selectAgentThreads({
      threads,
      include: [t("focused-old", { settled: true, updatedAtMs: 0 })],
      isHost: (x) => x.projectId === "host-project",
      nowMs: now,
      max: 27
    })
    expect(selected.map((x) => x.threadId)).toEqual(["open", "recent-settled", "focused-old"])
  })
})

describe("gateway token", () => {
  it("compares tokens and reads them from the query or a bearer header", () => {
    expect(tokenMatches("abc", "abc")).toBe(true)
    expect(tokenMatches("abd", "abc")).toBe(false)
    expect(tokenMatches(null, "abc")).toBe(false)
    expect(tokenFromRequest("/rpc?token=xyz", undefined)).toBe("xyz")
    expect(tokenFromRequest("/status", "Bearer xyz")).toBe("xyz")
    expect(tokenFromRequest("/status", undefined)).toBeNull()
  })

  it("builds the pairing URL and rejects non-WebSocket URLs", () => {
    expect(pairingUrl("wss://gateway.example:8443/rpc", "tok")).toBe("wss://gateway.example:8443/rpc?token=tok")
    expect(() => pairingUrl("https://gateway.example/rpc", "tok")).toThrow()
    expect(() => pairingUrl("wss://gateway.example/other", "tok")).toThrow()
  })

  it("rejects requests without the token except /health", async () => {
    const app = Layer.mergeAll(
      HttpRouter.add("GET", "/health", HttpServerResponse.text("ok")),
      HttpRouter.add("GET", "/status", HttpServerResponse.text("status")),
      GatewayAuthMiddleware("secret-token")
    )
    const { handler, dispose } = HttpRouter.toWebHandler(app, { disableLogger: true })
    try {
      const status = async (path: string, headers: Record<string, string> = {}) =>
        (await handler(new Request(`http://localhost${path}`, { headers }))).status
      expect(await status("/health")).toBe(200)
      expect(await status("/status")).toBe(401)
      expect(await status("/status?token=wrong")).toBe(401)
      expect(await status("/status?token=secret-token")).toBe(200)
      expect(await status("/status", { authorization: "Bearer secret-token" })).toBe(200)
      expect(await status("/rpc")).toBe(401)
    } finally {
      await dispose()
    }
  })
})
