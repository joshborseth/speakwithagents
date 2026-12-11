import { BunServices } from "@effect/platform-bun"
import { describe, expect, it } from "@effect/vitest"
import { ActionReceipt, AgentId, Events } from "@swa/protocol"
import { Effect, FileSystem, Layer, Redacted, Schema } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { SqlClient } from "effect/sql"
import { GatewayAuthMiddleware } from "../src/auth/GatewayToken.ts"
import { DeliveriesLive } from "../src/cluster/ClusterLayer.ts"
import { TurnDeliveries } from "../src/cluster/TurnDeliveries.ts"
import { EventLogRouteLive, EventLogStoreLive } from "../src/eventlog/EventLogServerLayer.ts"
import { clampHistoryLimit, SpeechHistory, SpeechHistoryLive } from "../src/eventlog/SpeechHistory.ts"
import { SpeechJournal, SpeechJournalLive } from "../src/eventlog/SpeechJournal.ts"
import { pruneSpeechLog } from "../src/eventlog/SpeechLogRetention.ts"
import { SqlGatewayStoreLive } from "../src/store/GatewayStore.ts"
import { NodeSqliteLive } from "./NodeSqlite.ts"

const upgradeHeaders = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-version": "13",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ=="
}

const receipt = (i: number) =>
  new ActionReceipt({
    id: `receipt-${i}`,
    kind: "sent",
    summary: `Sent ${i}`,
    heardText: `message ${i}`,
    agentId: AgentId.make("thread-george"),
    agentName: "George",
    environment: "work",
    timestampMs: i
  })

describe("/eventlog access", () => {
  it("refuses the event-log WebSocket without the gateway token", async () => {
    const app = Layer.mergeAll(
      EventLogRouteLive,
      HttpRouter.add("GET", "/health", HttpServerResponse.text("ok")),
      GatewayAuthMiddleware(Redacted.make("secret-token"))
    ).pipe(Layer.provide(EventLogStoreLive), Layer.provide(NodeSqliteLive(":memory:")))
    const { dispose, handler } = HttpRouter.toWebHandler(app, { disableLogger: true })
    try {
      const status = async (path: string, headers: Record<string, string> = {}) =>
        (await handler(new Request(`http://localhost${path}`, { headers: { ...upgradeHeaders, ...headers } }))).status
      expect(await status("/eventlog")).toBe(401)
      expect(await status("/eventlog?token=wrong")).toBe(401)
      expect(await status("/eventlog", { authorization: "Bearer wrong" })).toBe(401)
      // With the token the request reaches the event-log route (which then tries to upgrade).
      expect(await status("/eventlog?token=secret-token")).not.toBe(401)
      expect(await status("/eventlog", { authorization: "Bearer secret-token" })).not.toBe(401)
    } finally {
      await dispose()
    }
  })
})

describe("one SQLite file for the event log, the cluster and the store", () => {
  it.live("takes concurrent writes from all three without lock errors", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "swa-eventlog-test-" })
      const layer = Layer.mergeAll(SpeechJournalLive, DeliveriesLive(60), SqlGatewayStoreLive).pipe(
        Layer.provideMerge(EventLogStoreLive),
        Layer.provideMerge(NodeSqliteLive(`${dir}/gateway.sqlite`))
      )
      yield* Effect.gen(function*() {
        const journal = yield* SpeechJournal
        const deliveries = yield* TurnDeliveries
        const sql = yield* SqlClient.SqlClient
        const warnings: Array<string> = []
        yield* Effect.all(
          [
            Effect.forEach(
              Array.from({ length: 150 }, (_, i) => i),
              (i) => journal.record({ event: "ActionExecuted", payload: { receipt: receipt(i) } }),
              { concurrency: "unbounded", discard: true }
            ),
            Effect.forEach(
              Array.from({ length: 20 }, (_, i) => i),
              (i) =>
                deliveries.offer({
                  agentId: AgentId.make(`thread-${i}`),
                  turnId: `run:${i}`,
                  kind: "run_settled",
                  spokenText: `Reply ${i}.`,
                  canExpandMore: false,
                  attachments: [],
                  offeredAtMs: i
                }),
              { concurrency: "unbounded", discard: true }
            )
          ],
          { concurrency: "unbounded", discard: true }
        ).pipe(Effect.tapCause((cause) => Effect.sync(() => warnings.push(String(cause)))))
        expect(warnings).toEqual([])
        const [{ count }] = yield* sql<{ readonly count: number }>`SELECT COUNT(*) AS count FROM effect_events`
        expect(count).toBe(150)
        const pending = yield* Effect.forEach(Array.from({ length: 20 }, (_, i) => i), (i) =>
          deliveries.pending(AgentId.make(`thread-${i}`)))
        expect(pending.every((p) => p !== null)).toBe(true)
        const [journalMode] = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode`
        expect(journalMode?.journal_mode).toBe("wal")
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)), 30_000)

  it("the event payload schemas accept entries written before the optional fields existed", () => {
    const decode = Schema.decodeUnknownSync(Events.AgentSpokePayload)
    const old = decode({
      id: "u1",
      agentId: "thread-george",
      agentName: "George",
      environment: "work",
      text: "Done.",
      canExpandMore: false,
      at: 1
    })
    expect(old.threadTitle).toBeUndefined()
  })
})

describe("ListSpeechHistory (speech history read back from the event log)", () => {
  const layer = Layer.mergeAll(SpeechJournalLive, SpeechHistoryLive).pipe(
    Layer.provideMerge(EventLogStoreLive),
    Layer.provideMerge(NodeSqliteLive(":memory:"))
  )
  const said = (i: number) => ({
    event: "UserSaid" as const,
    payload: { id: `said-${i}`, environment: "work" as const, text: `line ${i}`, targetAgentId: null, at: i, source: "voice" as const }
  })

  it.effect("is empty for an empty log", () =>
    Effect.gen(function*() {
      const history = yield* SpeechHistory
      expect(yield* history.recent()).toEqual([])
    }).pipe(Effect.provide(layer)))

  it.effect("returns only speech events, oldest first, with their full payloads", () =>
    Effect.gen(function*() {
      const journal = yield* SpeechJournal
      const history = yield* SpeechHistory
      yield* journal.record(said(1))
      yield* journal.record({
        event: "HostReplied",
        payload: { id: "utt-host", environment: "work", text: "Everyone is busy.", at: 2, canExpandMore: false, attachments: [] }
      })
      yield* journal.record({ event: "ActionExecuted", payload: { receipt: receipt(3) } })
      yield* journal.record({
        event: "AgentSpoke",
        payload: {
          id: "utt-george",
          agentId: AgentId.make("thread-george"),
          agentName: "George",
          environment: "work",
          text: "Done.",
          canExpandMore: true,
          at: 4,
          threadTitle: "Auth refactor"
        }
      })
      const entries = yield* history.recent()
      expect(entries.map((e) => e._tag)).toEqual(["UserSaid", "HostReplied", "AgentSpoke"])
      expect(entries.map((e) => e.payload.id)).toEqual(["said-1", "utt-host", "utt-george"])
      const spoke = entries[2]
      expect(spoke?._tag === "AgentSpoke" && spoke.payload.threadTitle).toBe("Auth refactor")
      // The RPC's success schema accepts exactly what the reader returns.
      expect(() => Schema.decodeUnknownSync(Schema.Array(Events.SpeechHistoryEntry))(entries)).not.toThrow()
    }).pipe(Effect.provide(layer)))

  it.effect("returns the most recent `limit`, clamped to 1..500 (default 200)", () =>
    Effect.gen(function*() {
      const journal = yield* SpeechJournal
      const history = yield* SpeechHistory
      yield* Effect.forEach(Array.from({ length: 505 }, (_, i) => i), (i) => journal.record(said(i)), { discard: true })
      const ids = (entries: ReadonlyArray<Events.SpeechHistoryEntry>) => entries.map((e) => e.payload.id)
      expect(ids(yield* history.recent(3))).toEqual(["said-502", "said-503", "said-504"])
      expect(ids(yield* history.recent(0))).toEqual(["said-504"])
      expect(ids(yield* history.recent(-5))).toEqual(["said-504"])
      const def = yield* history.recent()
      expect(def).toHaveLength(200)
      expect(def[0]?.payload.id).toBe("said-305")
      const capped = yield* history.recent(10_000)
      expect(capped).toHaveLength(500)
      expect(capped[0]?.payload.id).toBe("said-5")
      expect(clampHistoryLimit(undefined)).toBe(200)
    }).pipe(Effect.provide(layer)), 30_000)
})

describe("speech-log retention", () => {
  it.live("prunes old entries but keeps the newest spoken lines that ListSpeechHistory returns", () =>
    Effect.gen(function*() {
      const journal = yield* SpeechJournal
      const history = yield* SpeechHistory
      const sql = yield* SqlClient.SqlClient
      const count = sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM effect_events`.pipe(
        Effect.map((rows) => Number(rows[0]?.n ?? 0))
      )
      // 30 spoken lines, then 40 action receipts after them.
      for (let i = 0; i < 30; i++) {
        yield* journal.record({
          event: "HostReplied",
          payload: { id: `h-${i}`, environment: "work", text: `reply ${i}`, at: i }
        })
      }
      for (let i = 0; i < 40; i++) {
        yield* journal.record({ event: "ActionExecuted", payload: { receipt: receipt(i) } })
      }
      expect(yield* count).toBe(70)
      const before = yield* history.recent(10)

      // Keep 20 entries overall, but never fewer than the newest 10 spoken lines.
      const deleted = yield* pruneSpeechLog({ keepEntries: 20, keepSpeech: 10 })
      expect(deleted).toBe(20)
      expect(yield* count).toBe(50)
      expect(yield* history.recent(10)).toEqual(before)

      // New writes keep counting up after a prune, and the history sees them.
      yield* journal.record({ event: "HostReplied", payload: { id: "h-new", environment: "work", text: "new", at: 99 } })
      const latest = yield* history.recent(1)
      expect(latest.map((e) => e._tag === "HostReplied" ? e.payload.text : "")).toEqual(["new"])
      // Nothing to prune twice in a row with the same limits.
      expect(yield* pruneSpeechLog({ keepEntries: 1000, keepSpeech: 10 })).toBe(0)
    }).pipe(Effect.provide(
      Layer.mergeAll(SpeechJournalLive, SpeechHistoryLive).pipe(
        Layer.provideMerge(EventLogStoreLive),
        Layer.provideMerge(NodeSqliteLive(":memory:"))
      )
    )))
})
