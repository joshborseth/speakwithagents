import { describe, expect, it } from "@effect/vitest"
import { AgentId, ALL_AGENT_PERSONAS, AudioChunk, type GatewayEvent, SessionId, SttResult } from "@swa/protocol"
import { Deferred, Effect, Exit, Fiber, Layer, Redacted, Stream } from "effect"
import { TestClock } from "effect/testing"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { assignPersonas } from "../src/agents/PersonaRegistry.ts"
import { selectAgentThreads } from "../src/agents/AgentView.ts"
import { GatewayAuthMiddleware, pairingUrl, tokenFromRequest, tokenMatches } from "../src/auth/GatewayToken.ts"
import { TurnDeliveries } from "../src/cluster/TurnDeliveries.ts"
import { GatewayStore } from "../src/store/GatewayStore.ts"
import { GatewayHub } from "../src/rpc/GatewayHub.ts"
import { pcm16ToWav, Stt } from "../src/speech/Stt.ts"
import { Tts } from "../src/speech/Tts.ts"
import { T3Client, type T3ThreadSummary } from "../src/t3/T3Client.ts"
import { collectUntil, eventually, hubLayer, JournalRecorder, Recorder } from "./helpers.ts"

const makeTestLayer = (transcript = "What's George up to?", recorder?: Recorder, journal?: JournalRecorder) =>
  hubLayer({ transcript, ...(recorder ? { recorder } : {}), ...(journal ? { journal } : {}) })

const pcmFrame = (bytes = 6400, seq = 0) =>
  new AudioChunk({ seq, pcm16: new Uint8Array(bytes), sampleRate: 16_000, final: true })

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
  it.live("runs OpenMic -> PushAudio -> CloseMic -> Hex STT -> HostRouter -> Kokoro TTS events", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const collected: Array<GatewayEvent> = []
      const listener = yield* collectUntil(hub, (e) => e._tag === "UtteranceEnded", collected)
      yield* Effect.yieldNow

      const sessionId = SessionId.make("sess-1")
      const sttStream = yield* hub.openMic({ sessionId, focusAgentId: null, handsFree: false })
      const sttFiber = yield* Effect.forkScoped(Stream.runCollect(sttStream))

      yield* hub.pushAudio(sessionId, pcmFrame())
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

  it.live("supports silent-tap RequestMore and barge-in Interrupt", () =>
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

  it.live("RequestMore says it did not play when another device has the mic open", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const george = AgentId.make("thread-george")
      yield* hub.hearWaiting(george)
      yield* hub.openMic({ sessionId: SessionId.make("s-phone"), focusAgentId: null, handsFree: false, clientId: "phone" })
      const before = events.length
      const more = yield* hub.requestMore(george)
      expect(more).toBe(false)
      expect(events.slice(before).filter((e) => e._tag === "UtteranceStarted")).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )

  it.live("speaks a focused agent's reply in its own voice when its run settles", () => {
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

  it.live("announces a thread that starts waiting for the user", () =>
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

  it.live("demo: a fake approval says what it asks for, keeping the path out of speech", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const t3 = yield* T3Client
      const collected: Array<GatewayEvent> = []
      const listener = yield* collectUntil(hub, (e) => e._tag === "AgentWaiting", collected)
      yield* Effect.yieldNow
      // The smoke scenarios' approval prompt: the demo T3 opens the approval a real agent would.
      yield* t3.sendMessage({
        threadId: AgentId.make("thread-michael"),
        message: "Use the Write tool to create the file .claude/swa-smoke.txt containing hi, then say done.",
        mode: "restart"
      })
      yield* Fiber.join(listener)
      const waiting = collected.find((e) => e._tag === "AgentWaiting")
      expect(waiting?._tag).toBe("AgentWaiting")
      if (waiting?._tag !== "AgentWaiting") return
      expect(waiting.spokenPrompt).toBe("Michael wants to write a file in the dot claude folder.")
      expect(waiting.agent.pending).toMatchObject({
        kind: "approval",
        summary: "Wants to write a file in the .claude folder",
        detail: ".claude/swa-smoke.txt\nThe agent asked to edit .claude/swa-smoke.txt, which is a sensitive file."
      })
      expect(waiting.spokenPrompt).not.toContain("swa-smoke")

      // The seeded demo approval is a shell command; the command itself is never part of the line.
      const agents = yield* hub.listAgents()
      const george = agents.find((a) => a.id === "thread-george")
      expect(george?.pending?.summary).toBe("Wants to run a shell command")
      expect(george?.pending?.detail).toContain("session token migration")
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )

  it.live("lists agents with unique persona names", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const agents = yield* hub.listAgents()
      const names = agents.map((a) => a.persona.name)
      expect(new Set(names).size).toBe(names.length)
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )
})

/** STT that blocks until `release` completes, to hold a transcription in flight. */
const gatedStt = (release: Deferred.Deferred<void>, text: string) =>
  Layer.succeed(Stt, {
    provider: "gated",
    transcribePcm16: () =>
      Deferred.await(release).pipe(Effect.as(new SttResult({ text, partial: false, durationMs: 1 })))
  })

/** TTS that sends one chunk and then keeps "playing" until interrupted. */
const endlessTts = Layer.succeed(Tts, {
  provider: "endless",
  synthesize: () =>
    Stream.concat(
      Stream.succeed(new AudioChunk({ seq: 0, pcm16: new Uint8Array(4), sampleRate: 24_000, final: false })),
      Stream.never
    )
})

const startedIds = (events: ReadonlyArray<GatewayEvent>) =>
  events.flatMap((e) => (e._tag === "UtteranceStarted" ? [e.utteranceId] : []))
const endedIds = (events: ReadonlyArray<GatewayEvent>) =>
  events.flatMap((e) => (e._tag === "UtteranceEnded" ? [e.utteranceId] : []))

const recordAll = (hub: GatewayHub["Service"], into: Array<GatewayEvent>) =>
  Effect.gen(function*() {
    yield* Effect.forkScoped(hub.events.pipe(Stream.runForEach((e) => Effect.sync(() => void into.push(e)))))
    yield* Effect.yieldNow
  })

describe("GatewayHub mic sessions", () => {
  it.live("an empty recording skips STT, gives one empty final transcript and routes nothing", () => {
    let sttCalls = 0
    const countingStt = Layer.succeed(Stt, {
      provider: "counting",
      transcribePcm16: () => Effect.sync(() => (sttCalls += 1)).pipe(Effect.as(new SttResult({ text: "x", partial: false, durationMs: 1 })))
    })
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const sessionId = SessionId.make("empty")
      const results = yield* Effect.forkScoped(Stream.runCollect(yield* hub.openMic({ sessionId, focusAgentId: null, handsFree: false })))
      yield* hub.closeMic(sessionId)
      const stt = yield* Fiber.join(results)
      expect(stt.map((r) => r.text)).toEqual([""])
      expect(events.some((e) => e._tag === "HostThinking")).toBe(false)
      expect(sttCalls).toBe(0)
      // CloseMic again is a no-op.
      yield* hub.closeMic(sessionId)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: countingStt })))
  })

  it.live("drops a PushAudio that raced CloseMic", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const sessionId = SessionId.make("late")
      const results = yield* Effect.forkScoped(Stream.runCollect(yield* hub.openMic({ sessionId, focusAgentId: null, handsFree: false })))
      yield* hub.pushAudio(sessionId, pcmFrame())
      yield* hub.closeMic(sessionId)
      yield* hub.pushAudio(sessionId, pcmFrame(320, 1))
      expect((yield* Fiber.join(results)).map((r) => r.text)).toEqual(["What's George up to?"])
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )

  it.live("keeps audio that arrives before its OpenMic, and the user line carries its log id", () => {
    const journal = new JournalRecorder()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const sessionId = SessionId.make("overtaken")
      // PushAudio handled before OpenMic registered the session (separate RPC fibers).
      yield* hub.pushAudio(sessionId, pcmFrame(3200, 0))
      const results = yield* Effect.forkScoped(Stream.runCollect(yield* hub.openMic({ sessionId, focusAgentId: null, handsFree: false })))
      yield* hub.pushAudio(sessionId, pcmFrame(3200, 1))
      yield* hub.closeMic(sessionId)
      expect((yield* Fiber.join(results)).map((r) => r.text)).toEqual(["What's George up to?"])
      const thinking = events.find((e) => e._tag === "HostThinking")
      const userSaidId = thinking?._tag === "HostThinking" ? thinking.userSaidId : undefined
      expect(userSaidId).toBeDefined()
      yield* eventually(Effect.sync(() => journal.of("UserSaid").length === 1))
      expect(journal.of("UserSaid")[0]?.payload.id).toBe(userSaidId)
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer(undefined, undefined, journal)))
  })

  it.live("a CloseMic that overtakes its OpenMic still transcribes once the session opens", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const sessionId = SessionId.make("closed-first")
      yield* hub.pushAudio(sessionId, pcmFrame())
      yield* hub.closeMic(sessionId)
      const results = yield* Stream.runCollect(yield* hub.openMic({ sessionId, focusAgentId: null, handsFree: false }))
      expect(results.map((r) => r.text)).toEqual(["What's George up to?"])
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )

  it.live("a second OpenMic during transcription keeps the first reply from playing over it", () => {
    const release = Deferred.makeUnsafe<void>()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const first = SessionId.make("first")
      yield* hub.openMic({ sessionId: first, focusAgentId: null, handsFree: false })
      yield* hub.pushAudio(first, pcmFrame())
      const closing = yield* Effect.forkScoped(hub.closeMic(first))
      yield* Effect.sleep("20 millis")
      // The user presses again while the first capture is still being transcribed.
      const second = SessionId.make("second")
      yield* hub.openMic({ sessionId: second, focusAgentId: null, handsFree: false })
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(closing)
      // The first utterance was heard and routed, but its spoken reply is stale.
      expect(events.filter((e) => e._tag === "HostThinking")).toHaveLength(1)
      expect(startedIds(events)).toEqual([])
      // The second capture still works normally.
      yield* hub.pushAudio(second, pcmFrame())
      yield* hub.closeMic(second)
      yield* eventually(Effect.sync(() => startedIds(events).length === 1))
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: gatedStt(release, "What's George up to?") })))
  })
})

describe("GatewayHub stopped runs", () => {
  const michael = AgentId.make("thread-michael")

  it.live("speaking to a busy thread: its interrupted run is not spoken or bannered, the new reply is spoken", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const agentLines = () => events.flatMap((e) => (e._tag === "UtteranceStarted" && e.speaker === "agent" ? [e.text] : []))

      // A long task keeps Michael busy (the demo T3 opens a run that does not settle).
      yield* hub.handleSpokenText({ text: "Count the numbers 1 to 1000 slowly.", focusAgentId: michael })
      // Speaking to the busy thread: T3 interrupts the open run, then the new message runs.
      yield* hub.handleSpokenText({ text: "Please say hi instead.", focusAgentId: michael })

      yield* eventually(Effect.sync(() => agentLines().length > 0))
      yield* Effect.sleep("300 millis")
      expect(agentLines()).toHaveLength(1)
      expect(agentLines()[0]).toContain("Please say hi instead")
      expect(events.some((e) => e._tag === "AgentWaiting")).toBe(false)
      expect(events.some((e) => e._tag === "AgentUpdated" && e.agent.unheardSummary !== undefined)).toBe(false)
      expect(yield* deliveries.pending(michael)).toBeNull()
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )

  it.live("an interrupted or cancelled run only updates the agent, even hands-free", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* hub.setHandsFree("phone", true)
      for (const outcome of ["interrupted", "cancelled"]) {
        yield* hub.handleMilestone({ _tag: "RunSettled", threadId: michael, runId: `run-${outcome}`, outcome })
      }
      expect(events.map((e) => e._tag)).toEqual(["AgentUpdated", "AgentUpdated"])
      expect(events.every((e) => e._tag === "AgentUpdated" && e.reason === undefined && e.agent.unheardSummary === undefined)).toBe(true)
      expect(yield* deliveries.pending(michael)).toBeNull()
      expect(yield* deliveries.isKnown(michael, "run:run-interrupted")).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )
})

describe("GatewayHub barge-in", () => {
  /** TTS that plays until interrupted and then takes 300 ms (TestClock) to stop. */
  const slowStopTts = Layer.succeed(Tts, {
    provider: "slow-stop",
    synthesize: () =>
      Stream.concat(
        Stream.succeed(new AudioChunk({ seq: 0, pcm16: new Uint8Array(4), sampleRate: 24_000, final: false })),
        Stream.never
      ).pipe(Stream.ensuring(Effect.sleep("300 millis")))
  })
  const realPause = (ms: number) => Effect.promise(() => new Promise((r) => setTimeout(r, ms)))

  it.effect("a reply waiting for the previous line to stop never starts once the user opens the mic", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const t3 = yield* T3Client
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const michael = AgentId.make("thread-michael")

      // The Host's "sent" line is playing; the awaited reply arrives and must first stop it.
      yield* hub.handleSpokenText({ text: "Check the retry headers", focusAgentId: michael })
      const runId = (yield* t3.getThread(michael)).latestRunId ?? ""
      yield* Effect.forkChild(hub.handleMilestone({ _tag: "RunSettled", threadId: michael, runId, outcome: "completed" }))
      yield* realPause(50) // the reply is now waiting for the Host line's 300 ms stop

      // The user presses talk while it waits.
      const opened = events.length
      yield* Effect.forkChild(hub.openMic({ sessionId: SessionId.make("s1"), focusAgentId: null, handsFree: false }))
      yield* realPause(20)
      yield* TestClock.adjust("300 millis") // the Host line finishes stopping
      yield* realPause(100)

      const after = events.slice(opened)
      expect(after.some((e) => e._tag === "UtteranceEnded")).toBe(true)
      expect(after.filter((e) => e._tag === "UtteranceStarted")).toEqual([])
      expect(after.some((e) => e._tag === "UtteranceAudio")).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ tts: slowStopTts }))), 20_000)

  it.live("Interrupt stops playback at once and ends the utterance", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* hub.hearWaiting(AgentId.make("thread-george"))
      yield* eventually(Effect.sync(() => events.some((e) => e._tag === "UtteranceAudio")))
      const cut = yield* hub.interruptActive({ agentId: null, interruptThread: false })
      expect(cut.interrupted).toBe(true)
      expect(endedIds(events)).toEqual(startedIds(events))
      const again = yield* hub.interruptActive({ agentId: null, interruptThread: false })
      expect(again.interrupted).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ tts: endlessTts })))
  )

  it.live("concurrent mic opens, utterances and interrupts never leave two utterances playing", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const george = AgentId.make("thread-george")
      yield* Effect.all(
        [
          hub.hearWaiting(george),
          hub.openMic({ sessionId: SessionId.make("race"), focusAgentId: null, handsFree: false }),
          hub.hearWaiting(george),
          hub.interruptActive({ agentId: null, interruptThread: false }),
          hub.requestMore(george),
          hub.hearWaiting(george)
        ],
        { concurrency: "unbounded", discard: true }
      )
      yield* Effect.sleep("50 millis")
      const started = startedIds(events)
      const ended = new Set(endedIds(events))
      expect(started.filter((id) => !ended.has(id)).length).toBeLessThanOrEqual(1)
      yield* hub.interruptActive({ agentId: null, interruptThread: false })
      expect(started.every((id) => endedIds(events).includes(id))).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ tts: endlessTts })))
  )
})

describe("GatewayHub hands-free", () => {
  it.live("speaks agent updates while a client has hands-free on, and banners them after it turns off", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const george = AgentId.make("thread-george")

      expect(yield* hub.setHandsFree("phone", true)).toBe(true)
      yield* hub.handleMilestone({ _tag: "RunSettled", threadId: george, runId: "run-g-1", outcome: "completed" })
      expect(startedIds(events)).toHaveLength(1)

      expect(yield* hub.setHandsFree("phone", false)).toBe(false)
      yield* hub.handleMilestone({ _tag: "NeedsInput", threadId: george, requestId: "req-george-1", kind: "approval" })
      expect(startedIds(events)).toHaveLength(1)
      const waiting = events.find((e) => e._tag === "AgentWaiting")
      expect(waiting?._tag === "AgentWaiting" && waiting.agent.unheardSummary).toContain("George")
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )

  it.live("a client's hands-free ends with its last event subscription", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const feed = yield* Effect.forkScoped(Stream.runDrain(hub.subscribe("mac")))
      yield* Effect.sleep("20 millis")
      expect(yield* hub.setHandsFree("mac", true)).toBe(true)
      yield* Fiber.interrupt(feed)
      expect(yield* hub.setHandsFree("other", false)).toBe(false)
      // A legacy OpenMic (no clientId) still sets hands-free, as released apps expect.
      yield* hub.openMic({ sessionId: SessionId.make("legacy"), focusAgentId: null, handsFree: true })
      expect(yield* hub.setHandsFree("other", false)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )
})

describe("speech log", () => {
  it.live("records every utterance, user turn and action exactly once, keyed like the live events", () => {
    const recorder = new Recorder()
    const journal = new JournalRecorder()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      const listener = yield* collectUntil(hub, (e) => e._tag === "UtteranceStarted" && e.speaker === "agent", events)
      yield* Effect.yieldNow
      const res = yield* hub.handleSpokenText({ text: "Double check the retry headers", focusAgentId: AgentId.make("thread-michael") })
      yield* Fiber.join(listener)
      yield* eventually(Effect.sync(() => journal.of("AgentSpoke").length === 1))

      const said = journal.of("UserSaid")
      expect(said.map((e) => [e.payload.text, e.payload.source, e.payload.targetAgentId])).toEqual([
        ["Double check the retry headers", "typed", "thread-michael"]
      ])
      const actions = journal.of("ActionExecuted")
      expect(actions.map((e) => e.payload.receipt.id)).toEqual([res.receipt?.id])
      const started = events.filter((e) => e._tag === "UtteranceStarted")
      const hostUtterance = started.find((e) => e._tag === "UtteranceStarted" && e.speaker === "host")
      const agentUtterance = started.find((e) => e._tag === "UtteranceStarted" && e.speaker === "agent")
      expect(journal.of("HostReplied").map((e) => e.payload.id)).toEqual([hostUtterance?.utteranceId])
      const spoke = journal.of("AgentSpoke")
      expect(spoke.map((e) => e.payload.id)).toEqual([agentUtterance?.utteranceId])
      expect(spoke[0]?.payload.agentName).toBe("Michael")
      expect(spoke[0]?.payload.colorHex).toBe(agentUtterance?._tag === "UtteranceStarted" ? agentUtterance.colorHex : "")

      // A barge-in interrupt that acts on a thread is logged too.
      const cut = yield* hub.interruptActive({ agentId: AgentId.make("thread-michael"), interruptThread: true })
      yield* eventually(Effect.sync(() => journal.of("ActionExecuted").length === 2))
      expect(journal.of("ActionExecuted")[1]?.payload.receipt.id).toBe(cut.receipt?.id)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ recorder, journal })))
  })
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

  it("a clash goes to the most recently seen holder; the other thread gets a fresh name and its row goes", () => {
    const pool = ALL_AGENT_PERSONAS
    const existing = [
      { threadId: "a", personaId: "puck", assignedAtMs: 1, lastSeenAtMs: 1 },
      { threadId: "b", personaId: "puck", assignedAtMs: 5, lastSeenAtMs: 5 }
    ]
    const { personas, renamed, rows } = assignPersonas({ threadIds: ["a", "b"], existing, pool, nowMs: 10 })
    // b is the one the app showed as Puck most recently: it keeps the name.
    expect(personas.get("b")?.id).toBe("puck")
    expect(personas.get("a")?.id).not.toBe("puck")
    expect(renamed).toEqual(["a"])
    expect(rows.find((r) => r.threadId === "a")?.personaId).toBe(personas.get("a")?.id)
  })

  it("never takes a name from a thread seen in the last 30 minutes; a stale holder loses it and its row", () => {
    const pool = ALL_AGENT_PERSONAS.slice(0, 2)
    const nowMs = 10 * 60 * 60 * 1000
    const [p0, p1] = [pool[0]!.id, pool[1]!.id]
    const existing = [
      // Not listed right now, but seen a minute ago: its name is protected.
      { threadId: "recent", personaId: p0, assignedAtMs: 0, lastSeenAtMs: nowMs - 60_000 },
      // Not seen for two hours: its name may move.
      { threadId: "stale", personaId: p1, assignedAtMs: 0, lastSeenAtMs: nowMs - 2 * 60 * 60 * 1000 }
    ]
    const { deleted, personas } = assignPersonas({ threadIds: ["new"], existing, pool, nowMs })
    expect(personas.get("new")?.id).toBe(p1)
    expect(deleted).toEqual(["stale"])
  })
})

describe("persona changes reach the app", () => {
  it.live("a listing that renames a shown thread publishes a fresh AgentsSnapshot", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const store = yield* GatewayStore
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* hub.listAgents()
      expect(events.filter((e) => e._tag === "AgentsSnapshot")).toEqual([])
      // Another listed thread now holds George's name and was seen more recently.
      const rows = yield* store.loadPersonaAssignments()
      const george = rows.find((r) => r.threadId === "thread-george")!
      const michael = rows.find((r) => r.threadId === "thread-michael")!
      yield* store.savePersonaAssignments([{ ...michael, personaId: george.personaId, lastSeenAtMs: george.lastSeenAtMs + 1 }])
      const agents = yield* hub.listAgents()
      expect(agents.find((a) => a.id === "thread-michael")?.persona.id).toBe(george.personaId)
      expect(agents.find((a) => a.id === "thread-george")?.persona.id).not.toBe(george.personaId)
      yield* eventually(Effect.sync(() => events.some((e) => e._tag === "AgentsSnapshot")))
    }).pipe(Effect.scoped, Effect.provide(makeTestLayer()))
  )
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
    const tok = Redacted.make("tok")
    expect(Effect.runSync(pairingUrl("wss://gateway.example:8443/rpc", tok))).toBe("wss://gateway.example:8443/rpc?token=tok")
    expect(Exit.isFailure(Effect.runSyncExit(pairingUrl("https://gateway.example/rpc", tok)))).toBe(true)
    expect(Exit.isFailure(Effect.runSyncExit(pairingUrl("wss://gateway.example/other", tok)))).toBe(true)
  })

  it("rejects requests without the token except /health", async () => {
    const app = Layer.mergeAll(
      HttpRouter.add("GET", "/health", HttpServerResponse.text("ok")),
      HttpRouter.add("GET", "/status", HttpServerResponse.text("status")),
      GatewayAuthMiddleware(Redacted.make("secret-token"))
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
