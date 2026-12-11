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
import { SpeechJournal, SpeechJournalLive } from "../src/eventlog/SpeechJournal.ts"
import { SqlGatewayStoreLive } from "../src/store/GatewayStore.ts"
import { NodeSqliteLive } from "./NodeSqlite.ts"

const upgradeHeaders = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-version": "13",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ=="
}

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
