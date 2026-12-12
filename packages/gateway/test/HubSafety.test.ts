/**
 * The hub's safety rules: routing slots always released, milestone loops that survive defects,
 * agent updates never spoken over the user, replays never spoken unasked, bounded buffers, and
 * the playback ordering rules.
 */
import { describe, expect, it } from "@effect/vitest"
import { AgentId, AudioChunk, type GatewayEvent, SessionId } from "@swa/protocol"
import { Deferred, Effect, Exit, Fiber, Layer, Queue, Stream } from "effect"
import { TurnDeliveries } from "../src/cluster/TurnDeliveries.ts"
import { GatewayHub, MAX_SESSION_BYTES, SUBSCRIBER_AUDIO_LIMIT } from "../src/rpc/GatewayHub.ts"
import { Tts } from "../src/speech/Tts.ts"
import { FakeT3ClientLayer, T3Client, type T3MilestoneEvent } from "../src/t3/T3Client.ts"
import { eventually, hubLayer, presentAs } from "./helpers.ts"

const george = AgentId.make("thread-george")
const michael = AgentId.make("thread-michael")

/** Hooks into the fake T3 client; milestones come only from the test (or `milestones`). */
class Hooks {
  /** When set, `sendMessage` to this thread waits for the deferred it returns. */
  sendGate: ((threadId: string) => Deferred.Deferred<void> | undefined) | undefined = undefined
  sendCalls: Array<string> = []
  /** When set, `listThreads` waits for it once, then clears it. */
  listGate: Deferred.Deferred<void> | undefined = undefined
  listCalledWhileGated = false
  /** When true, `listThreads` dies (a defect, not a typed error). */
  listDies = false
  milestones: Stream.Stream<T3MilestoneEvent> = Stream.never
}

const hookedT3 = (hooks: Hooks) =>
  Layer.effect(
    T3Client,
    Effect.gen(function*() {
      const inner = yield* T3Client
      const service: T3Client["Service"] = {
        ...inner,
        listThreads: (opts) =>
          Effect.gen(function*() {
            if (hooks.listDies) return yield* Effect.die(new Error("listing exploded"))
            const gate = hooks.listGate
            if (gate) {
              hooks.listGate = undefined
              hooks.listCalledWhileGated = true
              yield* Deferred.await(gate)
            }
            return yield* inner.listThreads(opts)
          }),
        sendMessage: (args) =>
          Effect.gen(function*() {
            hooks.sendCalls.push(args.threadId)
            const gate = hooks.sendGate?.(args.threadId)
            if (gate) yield* Deferred.await(gate)
            return yield* inner.sendMessage(args)
          }),
        milestones: Stream.suspend(() => hooks.milestones)
      }
      return service
    })
  ).pipe(Layer.provide(FakeT3ClientLayer("work")))

const recordAll = (hub: GatewayHub["Service"], into: Array<GatewayEvent>) =>
  Effect.gen(function*() {
    yield* Effect.forkScoped(hub.events.pipe(Stream.runForEach((e) => Effect.sync(() => void into.push(e)))))
    yield* Effect.yieldNow
  })

const started = (events: ReadonlyArray<GatewayEvent>) => events.filter((e) => e._tag === "UtteranceStarted")
const agentStarted = (events: ReadonlyArray<GatewayEvent>) =>
  events.filter((e) => e._tag === "UtteranceStarted" && e.speaker === "agent")
const bannered = (events: ReadonlyArray<GatewayEvent>, id: AgentId) =>
  events.some((e) => e._tag === "AgentUpdated" && e.agent.id === id && e.agent.unheardSummary !== undefined)

/** TTS that sends one chunk and then keeps "playing" until interrupted. */
const endlessTts = Layer.succeed(Tts, {
  provider: "endless",
  synthesize: () =>
    Stream.concat(
      Stream.succeed(new AudioChunk({ seq: 0, pcm16: new Uint8Array(4), sampleRate: 24_000, final: false })),
      Stream.never
    )
})

/** Like `endlessTts`, but stopping it takes a moment (a TTS worker winding down). */
const slowStopTts = Layer.succeed(Tts, {
  provider: "slow-stop",
  synthesize: () =>
    Stream.concat(
      Stream.succeed(new AudioChunk({ seq: 0, pcm16: new Uint8Array(4), sampleRate: 24_000, final: false })),
      Stream.never
    ).pipe(Stream.ensuring(Effect.sleep("50 millis")))
})

/** TTS that sends many small chunks at once. */
const floodTts = (chunks: number) =>
  Layer.succeed(Tts, {
    provider: "flood",
    synthesize: () =>
      Stream.fromIterable(
        Array.from({ length: chunks }, (_, seq) =>
          new AudioChunk({ seq, pcm16: new Uint8Array(4), sampleRate: 24_000, final: seq === chunks - 1 })
        )
      )
  })

const settled = (threadId: AgentId, runId: string, extra: { replay?: boolean } = {}): T3MilestoneEvent => ({
  _tag: "RunSettled",
  threadId,
  runId,
  outcome: "completed",
  ...extra
})

describe("routing slots", () => {
  it.live("a focused utterance whose client goes away mid-routing releases the thread's slot", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      hooks.sendGate = (id) => (id === michael ? gate : undefined)
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)

      const request = yield* Effect.forkChild(hub.handleSpokenText({ text: "Look at the logs", focusAgentId: michael }))
      yield* eventually(Effect.sync(() => hooks.sendCalls.includes(michael)))
      // The app dropped the request (socket closed): the RPC fiber is interrupted.
      yield* Fiber.interrupt(request)

      // A later milestone of that thread is applied, not held forever.
      yield* hub.handleMilestone(settled(michael, "run-later"))
      expect(events.some((e) => e._tag === "AgentUpdated" && e.agent.id === michael && e.reason === "run_settled"))
        .toBe(true)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks) })))
  })

  it.live("a second utterance to a thread still routing joins its slot; milestones held meanwhile are kept", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const first = yield* Deferred.make<void>()
      const second = yield* Deferred.make<void>()
      let n = 0
      hooks.sendGate = (id) => (id === michael ? (n++ === 0 ? first : second) : undefined)
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)

      const a = yield* Effect.forkChild(hub.handleSpokenText({ text: "Check the headers", focusAgentId: michael }))
      yield* eventually(Effect.sync(() => hooks.sendCalls.length === 1))
      // A milestone of an older run arrives while the first utterance routes: held.
      yield* hub.handleMilestone(settled(michael, "run-older"))
      const b = yield* Effect.forkChild(hub.handleSpokenText({ text: "And the retries", focusAgentId: michael }))
      yield* eventually(Effect.sync(() => hooks.sendCalls.length === 2))
      expect(events.some((e) => e._tag === "AgentUpdated" && e.reason === "run_settled")).toBe(false)

      yield* Deferred.succeed(second, undefined)
      yield* Fiber.join(b)
      // The first is still routing: the held milestone still waits.
      expect(events.some((e) => e._tag === "AgentUpdated" && e.reason === "run_settled")).toBe(false)
      yield* Deferred.succeed(first, undefined)
      yield* Fiber.join(a)
      // Both finished: the held milestone is applied (it was not dropped by the second utterance).
      yield* eventually(Effect.sync(() =>
        events.some((e) => e._tag === "AgentUpdated" && e.agent.id === michael && e.reason === "run_settled")
      ))
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks) })))
  })
})

describe("milestone loops survive defects", () => {
  it.live("a defect while handling one milestone is logged and the next milestone still runs", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const queue = yield* Queue.unbounded<T3MilestoneEvent>()
      hooks.milestones = Stream.fromQueue(queue)
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)

      hooks.listDies = true
      const exit = yield* Effect.exit(hub.handleMilestone(settled(george, "run-boom")))
      expect(Exit.isSuccess(exit)).toBe(true)
      yield* Queue.offer(queue, settled(george, "run-boom-2"))
      yield* Effect.sleep("50 millis")
      hooks.listDies = false
      yield* Queue.offer(queue, settled(michael, "run-after"))
      yield* eventually(Effect.sync(() => events.some((e) => e._tag === "AgentUpdated" && e.agent.id === michael)))
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks) })))
  })

  it.live("a milestone stream that dies is started again", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const queue = yield* Queue.unbounded<T3MilestoneEvent>()
      let attempts = 0
      hooks.milestones = Stream.suspend(() =>
        attempts++ === 0 ? Stream.die(new Error("stream exploded")) : Stream.fromQueue(queue)
      )
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* Queue.offer(queue, settled(michael, "run-after-restart"))
      yield* eventually(Effect.sync(() => events.some((e) => e._tag === "AgentUpdated" && e.agent.id === michael)))
      expect(attempts).toBeGreaterThanOrEqual(2)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks) })))
  })
})

describe("agent updates never talk over the user", () => {
  it.live("live: nothing is spoken while a mic session is open; it is held instead", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      yield* hub.openMic({ sessionId: SessionId.make("talking"), focusAgentId: null, handsFree: true, clientId: "phone" })
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      yield* Effect.sleep("200 millis")
      expect(agentStarted(events)).toEqual([])
      expect(bannered(events, george)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks) })))
  })

  it.live("live: nothing is spoken over an utterance already playing", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* hub.hearWaiting(michael) // keeps playing (endless TTS)
      expect(started(events)).toHaveLength(1)
      yield* presentAs(hub, "phone", "live")
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      yield* Effect.sleep("200 millis")
      expect(started(events)).toHaveLength(1)
      expect(bannered(events, george)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks), tts: endlessTts })))
  })

  it.live("live with no capture and nothing playing: the update is spoken once the floor is free", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      yield* eventually(Effect.sync(() => agentStarted(events).length === 1))
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks) })))
  })

  it.live("an awaited reply is not spoken after a barge-in since the user asked; it is held", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const t3 = yield* T3Client
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* hub.handleSpokenText({ text: "Check the retry headers", focusAgentId: michael })
      const runId = (yield* t3.getThread(michael)).latestRunId!
      // The user barged in (tapped stop) after asking.
      yield* hub.interruptActive({ agentId: null, interruptThread: false })
      yield* hub.handleMilestone(settled(michael, runId))
      expect(agentStarted(events)).toEqual([])
      expect(bannered(events, michael)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks) })))
  })

  it.live("an awaited reply with no barge-in since is spoken", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const t3 = yield* T3Client
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* hub.handleSpokenText({ text: "Check the retry headers", focusAgentId: michael })
      const runId = (yield* t3.getThread(michael)).latestRunId!
      yield* hub.handleMilestone(settled(michael, runId))
      expect(agentStarted(events)).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks) })))
  })
})

describe("milestones raised while the gateway was down", () => {
  it.live("replays are kept to hear on request, never spoken unasked (even live), and a closed question is only a status", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")

      // An undelivered settled run and a still-open question from before the restart.
      yield* hub.handleMilestone(settled(michael, "run-while-down", { replay: true }))
      yield* hub.handleMilestone({ _tag: "NeedsInput", threadId: george, requestId: "req-george-1", kind: "approval", replay: true })
      yield* Effect.sleep("300 millis")
      expect(started(events)).toEqual([])
      expect((yield* deliveries.pending(michael))?.turnId).toBe("run:run-while-down")
      expect((yield* deliveries.pending(george))?.turnId).toBe("input:req-george-1")
      expect(bannered(events, michael)).toBe(true)
      expect(bannered(events, george)).toBe(true)

      // A replayed question for a thread with nothing pending any more: status only.
      const before = events.length
      yield* hub.handleMilestone({ _tag: "NeedsInput", threadId: michael, requestId: "req-old", kind: "user_input", replay: true })
      const after = events.slice(before)
      expect(after.map((e) => e._tag)).toEqual(["AgentUpdated"])
      expect(yield* deliveries.isKnown(michael, "input:req-old")).toBe(false)

      // Replayed again (T3 reconnect): no second banner.
      const count = events.filter((e) => e._tag === "AgentUpdated" && e.reason === "run_settled").length
      yield* hub.handleMilestone(settled(michael, "run-while-down", { replay: true }))
      expect(events.filter((e) => e._tag === "AgentUpdated" && e.reason === "run_settled")).toHaveLength(count)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks) })))
  })
})

describe("bounded buffers", () => {
  it.live("a mic session past 5 minutes of audio fails cleanly and keeps nothing", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const sessionId = SessionId.make("long")
      const results = yield* hub.openMic({ sessionId, focusAgentId: null, handsFree: false, clientId: "phone" })
      const resultsFiber = yield* Effect.forkChild(Stream.runCollect(results))
      const chunk = (seq: number) =>
        new AudioChunk({ seq, pcm16: new Uint8Array(1_000_000), sampleRate: 16_000, final: false })
      let failedAt = -1
      for (let i = 0; i < 12; i++) {
        const exit = yield* Effect.exit(hub.pushAudio(sessionId, chunk(i)))
        if (Exit.isFailure(exit)) {
          failedAt = i
          break
        }
      }
      expect(failedAt).toBe(Math.floor(MAX_SESSION_BYTES / 1_000_000))
      const outcome = yield* Fiber.await(resultsFiber)
      expect(Exit.isFailure(outcome)).toBe(true)
      expect(JSON.stringify(outcome)).toContain("Recording too long")
      // Later frames and the close are no-ops, not errors.
      yield* hub.pushAudio(sessionId, chunk(99))
      yield* hub.closeMic(sessionId)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks) })))
  })

  it.live("audio that overtook its OpenMic is capped too", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const sessionId = SessionId.make("early-long")
      for (let i = 0; i < 11; i++) {
        yield* hub.pushAudio(sessionId, new AudioChunk({ seq: i, pcm16: new Uint8Array(1_000_000), sampleRate: 16_000, final: false }))
      }
      const results = yield* hub.openMic({ sessionId, focusAgentId: null, handsFree: false, clientId: "phone" })
      const outcome = yield* Effect.exit(Stream.runCollect(results))
      expect(Exit.isFailure(outcome)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks) })))
  })

  it.live("a slow subscriber loses audio chunks but never the utterance's start and end", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const release = yield* Deferred.make<void>()
      const got: Array<GatewayEvent> = []
      // The subscriber reads the snapshot, then stalls until released.
      yield* Effect.forkScoped(
        hub.subscribe("slow").pipe(
          Stream.runForEach((e) =>
            Effect.gen(function*() {
              got.push(e)
              if (got.length === 1) yield* Deferred.await(release)
            })
          )
        )
      )
      yield* eventually(Effect.sync(() => got.length === 1))
      // A second subscriber that keeps up shows when the whole utterance has been published. Only
      // then is the slow one released, so what it holds is exactly what its buffer kept.
      const fast: Array<GatewayEvent> = []
      yield* Effect.forkScoped(hub.subscribe("fast").pipe(Stream.runForEach((e) => Effect.sync(() => fast.push(e)))))
      yield* eventually(Effect.sync(() => fast.length >= 1))
      yield* hub.hearWaiting(george)
      yield* eventually(Effect.sync(() => fast.some((e) => e._tag === "UtteranceEnded")))
      expect(fast.filter((e) => e._tag === "UtteranceAudio").length).toBeGreaterThan(SUBSCRIBER_AUDIO_LIMIT)
      yield* Deferred.succeed(release, undefined)
      yield* eventually(Effect.sync(() => got.some((e) => e._tag === "UtteranceEnded")))
      const audio = got.filter((e) => e._tag === "UtteranceAudio").length
      expect(got.some((e) => e._tag === "UtteranceStarted")).toBe(true)
      expect(audio).toBeGreaterThan(0)
      expect(audio).toBeLessThanOrEqual(SUBSCRIBER_AUDIO_LIMIT)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks), tts: floodTts(3_000) })))
  })

  it.live("presence set by an OpenMic without a clientId ends when the last subscriber leaves", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const feed = yield* Effect.forkScoped(Stream.runDrain(hub.subscribe("mac")))
      yield* Effect.sleep("20 millis")
      yield* hub.openMic({ sessionId: SessionId.make("legacy"), focusAgentId: null, handsFree: true })
      expect(yield* hub.setHandsFree("other", false)).toBe(true)
      yield* Fiber.interrupt(feed)
      expect(yield* hub.setHandsFree("other", false)).toBe(false)
      expect(yield* hub.setPresence("other", "live")).toBe("muted")
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks) })))
  })
})

describe("playback", () => {
  it.live("a new utterance starts only after the previous one has ended", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const t3 = yield* T3Client
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      // The Host's "sent" line is still playing when the agent's reply replaces it.
      yield* hub.handleSpokenText({ text: "Check the retry headers", focusAgentId: michael })
      yield* eventually(Effect.sync(() => events.some((e) => e._tag === "UtteranceAudio")))
      const runId = (yield* t3.getThread(michael)).latestRunId!
      yield* hub.handleMilestone(settled(michael, runId))
      yield* eventually(Effect.sync(() => started(events).length === 2))
      const [first, second] = started(events)
      const endFirst = events.findIndex((e) =>
        e._tag === "UtteranceEnded" && first?._tag === "UtteranceStarted" && e.utteranceId === first.utteranceId
      )
      const startSecond = events.indexOf(second!)
      expect(endFirst).toBeGreaterThanOrEqual(0)
      expect(endFirst).toBeLessThan(startSecond)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks), tts: slowStopTts })))
  })

  it.live("a waiting reply cut off by a barge-in before it played stays unheard", () => {
    const hooks = new Hooks()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      expect((yield* deliveries.pending(george))?.turnId).toBe("run:run-g-1")

      const gate = yield* Deferred.make<void>()
      hooks.listGate = gate
      const tap = yield* Effect.forkChild(hub.hearWaiting(george))
      yield* eventually(Effect.sync(() => hooks.listCalledWhileGated))
      // The user barged in before the reply could start.
      yield* hub.interruptActive({ agentId: null, interruptThread: false })
      yield* Deferred.succeed(gate, undefined)
      expect(yield* Fiber.join(tap)).toBe(false)
      yield* Effect.sleep("100 millis")
      expect((yield* deliveries.pending(george))?.turnId).toBe("run:run-g-1")
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ t3: hookedT3(hooks) })))
  })
})
