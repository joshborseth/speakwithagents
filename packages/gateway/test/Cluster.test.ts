/**
 * Durable deliveries on the real message path: the hub, the `AgentThread` entity and the
 * `TurnDelivery` workflow on a SQLite database (Node's driver in tests).
 */
import { BunServices } from "@effect/platform-bun"
import { describe, expect, it } from "@effect/vitest"
import { AgentId, type GatewayEvent } from "@swa/protocol"
import { Clock, Effect, Fiber, FileSystem, Layer, Stream } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { AgentThreadState, offerTurn, PendingDelivery, resolveTurn } from "../src/cluster/AgentThread.ts"
import { DeliveriesLive } from "../src/cluster/ClusterLayer.ts"
import { TurnDeliveries, type TurnOffer } from "../src/cluster/TurnDeliveries.ts"
import { GatewayHub } from "../src/rpc/GatewayHub.ts"
import { eventually, hubLayer, JournalRecorder, presentAs, Recorder } from "./helpers.ts"
import { NodeSqliteLive } from "./NodeSqlite.ts"

const george = AgentId.make("thread-george")
const michael = AgentId.make("thread-michael")
const settledGeorge = { _tag: "RunSettled", threadId: george, runId: "run-g-1", outcome: "completed" } as const

const recordAll = (hub: GatewayHub["Service"], into: Array<GatewayEvent>) =>
  Effect.gen(function*() {
    yield* Effect.forkScoped(hub.events.pipe(Stream.runForEach((e) => Effect.sync(() => void into.push(e)))))
    yield* Effect.yieldNow
  })

const utterances = (events: ReadonlyArray<GatewayEvent>) =>
  events.flatMap((e) => (e._tag === "UtteranceStarted" ? [e] : []))

/** A temporary directory for one test's database file, removed afterwards. */
const tempDb = Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "swa-gateway-test-" })
  return `${dir}/gateway.sqlite`
}).pipe(Effect.provide(BunServices.layer))

describe("AgentThread state transitions", () => {
  const delivery = (turnId: string) =>
    new PendingDelivery({
      agentId: george,
      turnId,
      kind: "run_settled",
      executionId: `exec-${turnId}`,
      spokenText: turnId,
      canExpandMore: false,
      attachments: [],
      offeredAtMs: 0
    })
  const empty = new AgentThreadState({ pending: null, delivered: [] })

  it("a newer turn supersedes the pending one, which is never offered again", () => {
    const a = offerTurn(empty, delivery("a"))
    const b = offerTurn(a.next, delivery("b"))
    expect(b.result.superseded?.turnId).toBe("a")
    expect(b.next.pending?.turnId).toBe("b")
    expect(offerTurn(b.next, delivery("a")).result.accepted).toBe(false)
  })

  it("spoken clears an older pending turn; other outcomes only their own", () => {
    const pending = offerTurn(empty, delivery("a")).next
    expect(resolveTurn(pending, "z", "timeout").next.pending?.turnId).toBe("a")
    const spoken = resolveTurn(pending, "b", "spoken")
    expect(spoken.result.cleared?.turnId).toBe("a")
    expect(spoken.next.pending).toBeNull()
    expect(spoken.next.delivered).toEqual(["b", "a"])
  })
})

describe("durable deliveries through the hub", () => {
  it.live("(a) a settled turn nobody asked about becomes a pending delivery", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)

      yield* hub.handleMilestone(settledGeorge)

      expect(utterances(events)).toEqual([])
      const updated = events.find((e) => e._tag === "AgentUpdated")
      expect(updated?._tag === "AgentUpdated" && updated.reason).toBe("run_settled")
      const unheard = updated?._tag === "AgentUpdated" ? updated.agent.unheardSummary : undefined
      expect(unheard).toContain("auth refactor is done")

      const pending = yield* deliveries.pending(george)
      expect(pending?.turnId).toBe("run:run-g-1")
      expect(pending?.spokenText).toBe(unheard)
      const snapshot = yield* hub.snapshotAgents()
      expect(snapshot.find((a) => a.id === george)?.unheardSummary).toBe(unheard)
      expect(snapshot.find((a) => a.id === michael)?.unheardSummary).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(hubLayer())))

  it.live("(b) HearWaiting speaks the delivery's stored text and marks it delivered", () => {
    const journal = new JournalRecorder()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* hub.handleMilestone(settledGeorge)
      const pending = yield* deliveries.pending(george)

      yield* hub.hearWaiting(george)

      const [spoken] = utterances(events)
      expect(spoken?.agentName).toBe("George")
      expect(spoken?.text).toBe(pending?.spokenText)
      yield* eventually(deliveries.pending(george).pipe(Effect.map((p) => p === null)))
      expect(yield* deliveries.isKnown(george, "run:run-g-1")).toBe(true)
      // The settled run is replayed (e.g. T3 reconnect): no second banner, nothing pending.
      yield* hub.handleMilestone(settledGeorge)
      expect(yield* deliveries.pending(george)).toBeNull()
      expect(events.filter((e) => e._tag === "AgentUpdated" && e.reason === "run_settled")).toHaveLength(1)
      yield* eventually(Effect.sync(() => journal.of("AgentSpoke").length === 1))
      expect(journal.of("AgentSpoke")[0]?.payload.id).toBe(spoken?.utteranceId)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ journal })))
  })

  it.effect("(c) the hear timeout ends the workflow and the turn is not offered again", () =>
    Effect.gen(function*() {
      const deliveries = yield* TurnDeliveries
      // The cluster's own timers run on the TestClock too: keep it moving.
      const ticker = yield* Effect.forkChild(
        Effect.forever(TestClock.adjust("100 millis").pipe(Effect.andThen(Effect.promise(() => new Promise((r) => setTimeout(r, 1))))))
      )
      const offer: TurnOffer = {
        agentId: george,
        turnId: "run:late",
        kind: "run_settled",
        spokenText: "Late news.",
        canExpandMore: false,
        attachments: [],
        offeredAtMs: 0
      }
      expect(yield* deliveries.offer(offer)).toBe("offered")
      const offeredAt = yield* Clock.currentTimeMillis
      while ((yield* deliveries.pending(george)) !== null) {
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 2)))
      }
      const expiredAfter = (yield* Clock.currentTimeMillis) - offeredAt
      yield* Fiber.interrupt(ticker)
      expect(expiredAfter).toBeGreaterThanOrEqual(60_000)
      expect(yield* deliveries.offer(offer)).toBe("duplicate")
    }).pipe(Effect.provide(DeliveriesLive(60).pipe(Layer.provide(NodeSqliteLive(":memory:"))))), 30_000)

  it.live("(d) a restart keeps held deliveries and does not re-announce delivered turns", () =>
    Effect.gen(function*() {
      const db = yield* tempDb
      const settledMichael = { _tag: "RunSettled", threadId: michael, runId: "run-m-1", outcome: "completed" } as const

      // First run: Michael's reply is spoken as it arrives (live); George's waits while muted.
      yield* Effect.gen(function*() {
        const hub = yield* GatewayHub
        const deliveries = yield* TurnDeliveries
        const events: Array<GatewayEvent> = []
        yield* recordAll(hub, events)
        yield* presentAs(hub, "phone", "live")
        yield* hub.handleMilestone(settledMichael)
        yield* eventually(Effect.sync(() => utterances(events).length === 1))
        yield* eventually(deliveries.pending(michael).pipe(Effect.map((p) => p === null)))
        yield* hub.setPresence("phone", "muted")
        yield* hub.handleMilestone(settledGeorge)
        expect((yield* deliveries.pending(george))?.turnId).toBe("run:run-g-1")
        expect(utterances(events)).toHaveLength(1)
      }).pipe(Effect.scoped, Effect.provide(hubLayer({ db })))

      // Second run on the same database file (presence is per connection; nobody is connected).
      yield* Effect.gen(function*() {
        const hub = yield* GatewayHub
        const deliveries = yield* TurnDeliveries
        const events: Array<GatewayEvent> = []
        yield* recordAll(hub, events)

        const pending = yield* deliveries.pending(george)
        expect(pending?.turnId).toBe("run:run-g-1")
        const snapshot = yield* hub.snapshotAgents()
        expect(snapshot.find((a) => a.id === george)?.unheardSummary).toBe(pending?.spokenText)
        expect(snapshot.find((a) => a.id === michael)?.unheardSummary).toBeUndefined()

        // T3 replays both settled runs after the restart: no banner, no chime, nothing spoken.
        yield* hub.handleMilestone(settledMichael)
        yield* hub.handleMilestone(settledGeorge)
        expect(events.filter((e) => e._tag === "AgentUpdated" && e.reason === "run_settled")).toEqual([])
        expect(yield* deliveries.pending(michael)).toBeNull()
        expect(utterances(events)).toEqual([])

        // The pending delivery still works end to end after the restart.
        yield* hub.hearWaiting(george)
        expect(utterances(events).map((u) => u.text)).toEqual([pending?.spokenText])
        yield* eventually(deliveries.pending(george).pipe(Effect.map((p) => p === null)))
      }).pipe(Effect.scoped, Effect.provide(hubLayer({ db })))
    }), 30_000)

  it.live("(e) an announced turn is recorded as delivered and not offered again", () => {
    const recorder = new Recorder()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)

      // Live: George's settled run is spoken once the floor is free.
      yield* presentAs(hub, "phone", "live")
      yield* hub.handleMilestone(settledGeorge)
      yield* eventually(Effect.sync(() => utterances(events).length === 1))
      yield* eventually(deliveries.pending(george).pipe(Effect.map((p) => p === null)))
      yield* hub.setPresence("phone", "muted")

      // The same run again (a replay): not offered, not spoken.
      yield* hub.handleMilestone(settledGeorge)
      expect(yield* deliveries.pending(george)).toBeNull()
      expect(utterances(events)).toHaveLength(1)
      expect(yield* deliveries.offer({
        agentId: george,
        turnId: "run:run-g-1",
        kind: "run_settled",
        spokenText: "again",
        canExpandMore: false,
        attachments: [],
        offeredAtMs: 0
      })).toBe("duplicate")
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ recorder })))
  })

  it.live("a newer turn supersedes an unheard one, whose workflow then ends", () =>
    Effect.gen(function*() {
      const deliveries = yield* TurnDeliveries
      const offer = (turnId: string): TurnOffer => ({
        agentId: george,
        turnId,
        kind: "run_settled",
        spokenText: turnId,
        canExpandMore: false,
        attachments: [],
        offeredAtMs: 0
      })
      expect(yield* deliveries.offer(offer("run:1"))).toBe("offered")
      expect(yield* deliveries.offer(offer("run:2"))).toBe("offered")
      expect((yield* deliveries.pending(george))?.turnId).toBe("run:2")
      expect(yield* deliveries.offer(offer("run:1"))).toBe("duplicate")
    }).pipe(Effect.provide(DeliveriesLive(60).pipe(Layer.provide(NodeSqliteLive(":memory:"))))))
})

describe("AgentThread message retention", () => {
  it.live("finished AgentThread requests are deleted from message storage after the retention", () =>
    Effect.gen(function*() {
      const deliveries = yield* TurnDeliveries
      const sql = yield* SqlClient.SqlClient
      const offer = (turnId: string): TurnOffer => ({
        agentId: george,
        turnId,
        kind: "run_settled",
        spokenText: turnId,
        canExpandMore: false,
        attachments: [],
        offeredAtMs: 0
      })
      const agentThreadRows = sql<{ readonly n: number }>`
        SELECT COUNT(*) AS n FROM cluster_messages WHERE entity_type = 'AgentThread'`.pipe(
        Effect.map((rows) => Number(rows[0]?.n ?? 0))
      )
      expect(yield* deliveries.offer(offer("run:1"))).toBe("offered")
      expect(yield* deliveries.offer(offer("run:2"))).toBe("offered")
      expect(yield* agentThreadRows).toBeGreaterThan(0)
      // Without a retention these rows stay forever; with one they are pruned once finished.
      yield* eventually(agentThreadRows.pipe(Effect.map((n) => n === 0)))
      // The entity state itself is untouched.
      expect((yield* deliveries.pending(george))?.turnId).toBe("run:2")
    }).pipe(Effect.provide(
      DeliveriesLive(60, { retention: "1 millis", interval: "50 millis" }).pipe(
        Layer.provideMerge(NodeSqliteLive(":memory:"))
      )
    )), 30_000)
})

/** An `AgentUpdated` for `agentId` that carries no unheard text: apps drop the banner on it. */
const clearsBanner = (agentId: AgentId) => (e: GatewayEvent) =>
  e._tag === "AgentUpdated" && e.agent.id === agentId && e.agent.unheardSummary === undefined && e.reason === undefined

describe("every connected app drops the banner when a delivery ends", () => {
  it.effect("on the hear timeout", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const ticker = yield* Effect.forkChild(
        Effect.forever(TestClock.adjust("100 millis").pipe(Effect.andThen(Effect.promise(() => new Promise((r) => setTimeout(r, 1))))))
      )
      yield* hub.handleMilestone(settledGeorge)
      const bannerAt = events.findIndex((e) => e._tag === "AgentUpdated" && e.agent.unheardSummary !== undefined)
      expect(bannerAt).toBeGreaterThanOrEqual(0)
      while ((yield* deliveries.pending(george)) !== null || !events.slice(bannerAt + 1).some(clearsBanner(george))) {
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 2)))
      }
      yield* Fiber.interrupt(ticker)
      expect(utterances(events)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ hearTimeoutSeconds: 60 }))), 30_000)

  it.live("when another device hears it", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* hub.handleMilestone(settledGeorge)
      const pending = yield* deliveries.pending(george)
      expect(pending).not.toBeNull()
      // This device only listens; the delivery is completed elsewhere (e.g. the phone's HearWaiting).
      yield* recordAll(hub, events)
      if (pending) yield* deliveries.markHeard(pending)
      yield* eventually(Effect.sync(() => events.some(clearsBanner(george))))
      expect(yield* deliveries.pending(george)).toBeNull()
    }).pipe(Effect.scoped, Effect.provide(hubLayer())))
})
