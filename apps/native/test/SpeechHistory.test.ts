import { describe, expect, it } from "@effect/vitest"
import { AgentId, HOST_MOVEMENT, personaById, type TranscriptItem } from "@swa/protocol"
import { Effect, Layer, Queue, Ref, Stream } from "effect"
import { TestClock } from "effect/testing"
import { appendLine, mergeHistory } from "../src/machine/Transcript.ts"
import { VoiceSession } from "../src/machine/VoiceMachine.ts"
import { AudioBridge } from "../src/services/AudioBridge.ts"
import { FeedbackService } from "../src/services/FeedbackService.ts"
import { GatewayClient } from "../src/services/GatewayClient.ts"
import { GlobalHotkeyService } from "../src/services/GlobalHotkeyService.ts"
import { LiveActivityService } from "../src/services/LiveActivityService.ts"
import {
  chooseHistorySource,
  eventLogUrl,
  SpeechHistory,
  SpeechHistoryError,
  type SpeechLogEntry,
  SpeechLogSource,
  toTranscriptItem
} from "../src/services/SpeechHistory.ts"

const PERSONAL = "wss://personal.example/rpc?token=p-secret"
const WORK = "wss://work.example/rpc?token=w-secret"
const george = personaById("george")!
const GEORGE = AgentId.make("agent-george")

const flush = Effect.gen(function*() {
  for (let i = 0; i < 4; i++) yield* Effect.yieldNow
  yield* TestClock.adjust("1 millis")
  for (let i = 0; i < 4; i++) yield* Effect.yieldNow
})

const agentSpoke = (id: string, text: string, at: number): SpeechLogEntry => ({
  _tag: "AgentSpoke",
  payload: { id, agentId: GEORGE, agentName: "George", environment: "work", text, canExpandMore: false, at }
})

const userSaid = (id: string, text: string, at: number): SpeechLogEntry => ({
  _tag: "UserSaid",
  payload: { id, environment: "work", text, targetAgentId: null, at }
})

/**
 * A source whose behaviour each test scripts per `/eventlog` URL: a queue to feed
 * entries, or a failure. Records every `open`.
 */
const makeFakeSource = Effect.gen(function*() {
  const opened = yield* Ref.make<ReadonlyArray<string>>([])
  const queues = new Map<string, Queue.Queue<SpeechLogEntry>>()
  const failures = new Map<string, SpeechHistoryError>()
  const queueFor = (url: string) =>
    Effect.gen(function*() {
      const existing = queues.get(url)
      if (existing !== undefined) return existing
      const q = yield* Queue.unbounded<SpeechLogEntry>()
      queues.set(url, q)
      return q
    })
  const layer = Layer.succeed(SpeechLogSource, {
    kind: "eventlog",
    open: (target) =>
      Stream.unwrap(
        Effect.gen(function*() {
          // Keyed by the /eventlog URL the real client would dial.
          const url = eventLogUrl(target.url)
          yield* Ref.update(opened, (list) => [...list, url])
          const failure = failures.get(url)
          if (failure !== undefined) return Stream.fail(failure)
          return Stream.fromQueue(yield* queueFor(url))
        })
      )
  })
  return {
    layer,
    opened: Ref.get(opened),
    feed: (url: string, entries: ReadonlyArray<SpeechLogEntry>) =>
      Effect.flatMap(queueFor(url), (q) => Queue.offerAll(q, entries)),
    fail: (url: string, error: SpeechHistoryError | null) =>
      Effect.sync(() => (error === null ? failures.delete(url) : failures.set(url, error)))
  }
})

const connectBoth = (gateway: Effect.Success<ReturnType<typeof GatewayClient.makeFake>>) =>
  Effect.gen(function*() {
    yield* GatewayClient.use((client) => client.configure({ personalUrl: PERSONAL, workUrl: WORK })).pipe(
      Effect.provide(gateway.layer)
    )
    yield* gateway.setStatus({ personal: { _tag: "Connected" }, work: { _tag: "Connected" } })
  })

describe("event-log URLs and lines", () => {
  it("derives /eventlog on the same host with the same token", () => {
    expect(eventLogUrl(PERSONAL)).toBe("wss://personal.example/eventlog?token=p-secret")
    expect(eventLogUrl("wss://h.example:8443/rpc/")).toBe("wss://h.example:8443/eventlog")
    expect(eventLogUrl("wss://h.example/gw?token=x")).toBe("wss://h.example/gw/eventlog?token=x")
  })

  it("maps logged lines to transcript lines with log: ids", () => {
    const line = toTranscriptItem(agentSpoke("utt-1", "Tests pass.", 10))
    expect(line).toMatchObject({ id: "log:utt-1", speaker: "agent", agentName: "George", colorHex: george.colorHex })
    expect(toTranscriptItem(userSaid("u-1", "status?", 5))).toMatchObject({ id: "log:u-1", speaker: "you" })
  })

  it("dedupes a logged utterance against its live line by id, and a heard line by words", () => {
    const live = toTranscriptItem(agentSpoke("utt-9", "Done.", 1_000))
    const liveLine = { ...live, id: "utt-9" } as TranscriptItem
    const liveYou = { ...toTranscriptItem(userSaid("x", "How is auth going?", 900)), id: "tx-you-900" } as TranscriptItem
    const merged = mergeHistory([liveYou, liveLine], [
      toTranscriptItem(userSaid("u-7", "how is auth going?", 950)),
      toTranscriptItem(agentSpoke("utt-9", "Done.", 1_000)),
      toTranscriptItem(agentSpoke("utt-8", "Earlier line.", 100))
    ])
    expect(merged.map((l) => l.id)).toEqual(["log:utt-8", "tx-you-900", "utt-9"])
    // And the other way round: a live line after its logged copy is not added again.
    expect(appendLine(merged, liveLine)).toBe(merged)
  })
})

describe("SpeechHistory", () => {
  it.effect("reads each connected gateway's history, then live lines, and stops when it disconnects", () =>
    Effect.gen(function*() {
      const gateway = yield* GatewayClient.makeFake()
      const source = yield* makeFakeSource
      yield* Effect.gen(function*() {
        const history = yield* SpeechHistory
        const received = yield* Ref.make<ReadonlyArray<ReadonlyArray<TranscriptItem>>>([])
        yield* history.items.pipe(
          Stream.runForEach((batch) => Ref.update(received, (all) => [...all, batch])),
          Effect.forkScoped
        )
        yield* flush
        expect(yield* source.opened).toEqual([])

        yield* source.feed(eventLogUrl(WORK), [agentSpoke("a", "One.", 1), agentSpoke("b", "Two.", 2)])
        yield* connectBoth(gateway)
        yield* flush
        expect([...(yield* source.opened)].sort()).toEqual([eventLogUrl(PERSONAL), eventLogUrl(WORK)].sort())
        expect((yield* Ref.get(received)).flat().map((l) => l.id)).toEqual(["log:a", "log:b"])

        // A live line arrives on the open connection.
        yield* source.feed(eventLogUrl(WORK), [agentSpoke("c", "Three.", 3)])
        yield* flush
        expect((yield* Ref.get(received)).flat().map((l) => l.id)).toEqual(["log:a", "log:b", "log:c"])
        expect((yield* history.states).work._tag).toBe("Reading")

        yield* gateway.setStatus({ personal: { _tag: "Connected" }, work: { _tag: "Failed", reason: "x", attempt: 1 } })
        yield* flush
        expect((yield* history.states).work._tag).toBe("Off")
      }).pipe(
        Effect.provide(SpeechHistory.layer().pipe(Layer.provide(Layer.merge(gateway.layer, source.layer))))
      )
    }))

  it.effect("a failing gateway retries with backoff without stopping the other one", () =>
    Effect.gen(function*() {
      const gateway = yield* GatewayClient.makeFake()
      const source = yield* makeFakeSource
      yield* source.fail(eventLogUrl(PERSONAL), new SpeechHistoryError({ reason: "Failed", message: "401" }))
      yield* Effect.gen(function*() {
        const history = yield* SpeechHistory
        const lines = yield* Ref.make(0)
        yield* history.items.pipe(Stream.runForEach((b) => Ref.update(lines, (n) => n + b.length)), Effect.forkScoped)
        yield* connectBoth(gateway)
        yield* flush
        yield* source.feed(eventLogUrl(WORK), [agentSpoke("w1", "Work line.", 1)])
        yield* flush
        expect(yield* Ref.get(lines)).toBe(1)
        expect((yield* history.states).personal).toEqual({ _tag: "Retrying", reason: "401" })

        const opensOf = (url: string) => Effect.map(source.opened, (o) => o.filter((u) => u === url).length)
        expect(yield* opensOf(eventLogUrl(PERSONAL))).toBe(1)
        yield* TestClock.adjust("2 seconds")
        yield* flush
        expect(yield* opensOf(eventLogUrl(PERSONAL))).toBe(2)
        yield* TestClock.adjust("4 seconds")
        yield* flush
        expect(yield* opensOf(eventLogUrl(PERSONAL))).toBe(3)
        // The working gateway was never reopened.
        expect(yield* opensOf(eventLogUrl(WORK))).toBe(1)
      }).pipe(
        Effect.provide(SpeechHistory.layer().pipe(Layer.provide(Layer.merge(gateway.layer, source.layer))))
      )
    }))

  it.effect("without WebCrypto (Hermes) it says why once and does not retry", () =>
    Effect.gen(function*() {
      const gateway = yield* GatewayClient.makeFake()
      yield* Effect.gen(function*() {
        const history = yield* SpeechHistory
        yield* connectBoth(gateway)
        yield* flush
        yield* TestClock.adjust("5 minutes")
        yield* flush
        const states = yield* history.states
        expect(states.personal._tag).toBe("Unavailable")
        expect(states.work._tag === "Unavailable" && states.work.reason).toContain("WebCrypto")
      }).pipe(
        Effect.provide(
          SpeechHistory.layer().pipe(
            Layer.provide(Layer.merge(gateway.layer, SpeechLogSource.layerRemote({ webCrypto: () => false })))
          )
        )
      )
    }))

  it.effect("history reaches the voice session's transcript, deduped against live lines", () =>
    Effect.gen(function*() {
      const gateway = yield* GatewayClient.makeFake()
      const source = yield* makeFakeSource
      const audio = yield* AudioBridge.makeFake()
      const feedback = yield* FeedbackService.makeFake()
      const liveActivity = yield* LiveActivityService.makeFake()
      const hotkey = yield* GlobalHotkeyService.makeFake()
      const deps = Layer.mergeAll(audio.layer, feedback.layer, liveActivity.layer, hotkey.layer, gateway.layer)
      const layer = VoiceSession.historyBridge.pipe(
        Layer.provide(SpeechHistory.layer().pipe(Layer.provide(Layer.merge(gateway.layer, source.layer)))),
        Layer.provideMerge(VoiceSession.layerLive.pipe(Layer.provide(deps)))
      )
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* TestClock.adjust("10 seconds")
        yield* gateway.emitEvent({
          _tag: "UtteranceStarted",
          utteranceId: "utt-live",
          speaker: "agent",
          agentId: GEORGE,
          agentName: "George",
          threadTitle: "Auth refactor",
          environment: "work",
          colorHex: george.colorHex,
          accentHex: george.accentHex,
          movement: HOST_MOVEMENT,
          text: "Live line.",
          canExpandMore: false,
          attachments: []
        })
        yield* flush
        yield* source.feed(eventLogUrl(WORK), [agentSpoke("old", "Old line.", 1_000), agentSpoke("utt-live", "Live line.", 10_000)])
        yield* connectBoth(gateway)
        yield* flush
        const ids = (yield* session.snapshot).transcript.map((l) => l.id)
        expect(ids).toEqual(["log:old", "utt-live"])
      }).pipe(Effect.provide(layer))
    }))
})

describe("history over ListSpeechHistory (no WebCrypto)", () => {
  const listCalls = (gateway: Effect.Success<ReturnType<typeof GatewayClient.makeFake>>, environment: string) =>
    Effect.map(gateway.calls, (calls) =>
      calls.filter((c) => c._tag === "ListSpeechHistory" && c.environment === environment).length)

  it("picks the event log only where WebCrypto exists", () => {
    expect(chooseHistorySource(true)).toBe("eventlog")
    expect(chooseHistorySource(false)).toBe("rpc")
  })

  it.effect("layerAuto switches source on WebCrypto", () =>
    Effect.gen(function*() {
      const gateway = yield* GatewayClient.makeFake()
      const kindWith = (webCrypto: boolean) =>
        SpeechLogSource.use((s) => Effect.succeed(s.kind)).pipe(
          Effect.provide(SpeechLogSource.layerAuto({ webCrypto: () => webCrypto }).pipe(Layer.provide(gateway.layer)))
        )
      expect(yield* kindWith(true)).toBe("eventlog")
      expect(yield* kindWith(false)).toBe("rpc")
    }))

  it.effect("lists each gateway's history on connect and again on every reconnect, and never polls", () =>
    Effect.gen(function*() {
      const gateway = yield* GatewayClient.makeFake()
      yield* gateway.setHistory("work", [userSaid("u1", "status?", 1), agentSpoke("a1", "All green.", 2)])
      yield* gateway.setHistory("personal", [])
      yield* Effect.gen(function*() {
        const history = yield* SpeechHistory
        const received = yield* Ref.make<ReadonlyArray<string>>([])
        yield* history.items.pipe(
          Stream.runForEach((batch) => Ref.update(received, (all) => [...all, ...batch.map((l) => l.id)])),
          Effect.forkScoped
        )
        yield* flush
        expect(yield* listCalls(gateway, "work")).toBe(0)

        yield* connectBoth(gateway)
        yield* flush
        expect(yield* Ref.get(received)).toEqual(["log:u1", "log:a1"])
        expect(yield* listCalls(gateway, "work")).toBe(1)
        expect(yield* listCalls(gateway, "personal")).toBe(1)
        expect((yield* history.states).work._tag).toBe("Reading")

        // Staying connected lists nothing more.
        yield* TestClock.adjust("10 minutes")
        yield* flush
        expect(yield* listCalls(gateway, "work")).toBe(1)

        // Work drops and comes back: it lists again (the transcript dedupes by id); personal is untouched.
        yield* gateway.setHistory("work", [agentSpoke("a1", "All green.", 2), agentSpoke("a2", "Merged.", 3)])
        yield* gateway.setStatus({ personal: { _tag: "Connected" }, work: { _tag: "Connecting", attempt: 1 } })
        yield* flush
        expect((yield* history.states).work._tag).toBe("Off")
        yield* gateway.setStatus({ personal: { _tag: "Connected" }, work: { _tag: "Connected" } })
        yield* flush
        expect(yield* listCalls(gateway, "work")).toBe(2)
        expect(yield* listCalls(gateway, "personal")).toBe(1)
        expect(yield* Ref.get(received)).toEqual(["log:u1", "log:a1", "log:a1", "log:a2"])
      }).pipe(
        Effect.provide(
          SpeechHistory.layer().pipe(
            Layer.provide(SpeechLogSource.layerRpc()),
            Layer.provide(gateway.layer)
          )
        )
      )
    }))

  it.effect("an older gateway without the RPC means no history, logged once, never retried", () =>
    Effect.gen(function*() {
      const gateway = yield* GatewayClient.makeFake()
      yield* gateway.setHistory("work", "Unknown request tag: ListSpeechHistory")
      yield* gateway.setHistory("personal", [agentSpoke("p1", "Personal line.", 1)])
      yield* Effect.gen(function*() {
        const history = yield* SpeechHistory
        const received = yield* Ref.make(0)
        yield* history.items.pipe(Stream.runForEach((b) => Ref.update(received, (n) => n + b.length)), Effect.forkScoped)
        yield* connectBoth(gateway)
        yield* flush
        yield* TestClock.adjust("5 minutes")
        yield* flush
        const states = yield* history.states
        expect(states.work._tag === "Unavailable" && states.work.reason).toContain("older than ListSpeechHistory")
        expect(yield* listCalls(gateway, "work")).toBe(1)
        // The other gateway is unaffected.
        expect(yield* Ref.get(received)).toBe(1)
      }).pipe(
        Effect.provide(
          SpeechHistory.layer().pipe(Layer.provide(SpeechLogSource.layerRpc()), Layer.provide(gateway.layer))
        )
      )
    }))

  it.effect("any other failure retries with backoff", () =>
    Effect.gen(function*() {
      const gateway = yield* GatewayClient.makeFake()
      yield* gateway.setHistory("work", "GatewayUnavailable: event log not ready")
      yield* Effect.gen(function*() {
        const history = yield* SpeechHistory
        yield* connectBoth(gateway)
        yield* flush
        expect((yield* history.states).work._tag).toBe("Retrying")
        yield* gateway.setHistory("work", [agentSpoke("w1", "Back.", 1)])
        yield* TestClock.adjust("2 seconds")
        yield* flush
        expect(yield* listCalls(gateway, "work")).toBe(2)
        expect((yield* history.states).work._tag).toBe("Reading")
      }).pipe(
        Effect.provide(
          SpeechHistory.layer().pipe(Layer.provide(SpeechLogSource.layerRpc()), Layer.provide(gateway.layer))
        )
      )
    }))

  it.effect("RPC history reaches the voice session's transcript, deduped against live lines", () =>
    Effect.gen(function*() {
      const gateway = yield* GatewayClient.makeFake()
      const audio = yield* AudioBridge.makeFake()
      const feedback = yield* FeedbackService.makeFake()
      const liveActivity = yield* LiveActivityService.makeFake()
      const hotkey = yield* GlobalHotkeyService.makeFake()
      const deps = Layer.mergeAll(audio.layer, feedback.layer, liveActivity.layer, hotkey.layer, gateway.layer)
      const layer = VoiceSession.historyBridge.pipe(
        Layer.provide(SpeechHistory.layer().pipe(Layer.provide(SpeechLogSource.layerRpc()), Layer.provide(gateway.layer))),
        Layer.provideMerge(VoiceSession.layerLive.pipe(Layer.provide(deps)))
      )
      yield* gateway.setHistory("work", [agentSpoke("old", "Old line.", 1_000), agentSpoke("utt-live", "Live line.", 10_000)])
      yield* Effect.gen(function*() {
        const session = yield* VoiceSession
        yield* TestClock.adjust("10 seconds")
        yield* gateway.emitEvent({
          _tag: "UtteranceStarted",
          utteranceId: "utt-live",
          speaker: "agent",
          agentId: GEORGE,
          agentName: "George",
          threadTitle: "Auth refactor",
          environment: "work",
          colorHex: george.colorHex,
          accentHex: george.accentHex,
          movement: HOST_MOVEMENT,
          text: "Live line.",
          canExpandMore: false,
          attachments: []
        })
        yield* flush
        yield* connectBoth(gateway)
        yield* flush
        // A reconnect lists the same lines again; nothing doubles.
        yield* gateway.setStatus({ personal: { _tag: "Connected" }, work: { _tag: "Connecting", attempt: 1 } })
        yield* flush
        yield* gateway.setStatus({ personal: { _tag: "Connected" }, work: { _tag: "Connected" } })
        yield* flush
        expect((yield* session.snapshot).transcript.map((l) => l.id)).toEqual(["log:old", "utt-live"])
      }).pipe(Effect.provide(layer))
    }))
})
