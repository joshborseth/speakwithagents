import { type AgentId, type Environment, type GatewayEvent, type Presence } from "@swa/protocol"
import { Effect, Layer, Ref, Stream } from "effect"
import { type AgentBriefs, AgentBriefsNone } from "../src/agents/AgentBriefs.ts"
import { PersonaRegistry, PersonaRegistryLive } from "../src/agents/PersonaRegistry.ts"
import { toAgentView } from "../src/agents/AgentView.ts"
import { DeliveriesLive } from "../src/cluster/ClusterLayer.ts"
import { GatewayConfig, type GatewaySettings } from "../src/config/GatewayConfig.ts"
import { type SpeechEntry, SpeechJournal } from "../src/eventlog/SpeechJournal.ts"
import { AddressDecider, GatewayHub, GatewayHubLive } from "../src/rpc/GatewayHub.ts"
import { FakeSttLive, type Stt } from "../src/speech/Stt.ts"
import { FakeTtsLive, type Tts } from "../src/speech/Tts.ts"
import { MemoryGatewayStoreLive } from "../src/store/GatewayStore.ts"
import type { AddressDecision, AddressInput } from "../src/t3/Addressing.ts"
import { HOST_THREAD_TITLE, HostRouter, HostRouterLive, type HostRouterOptions } from "../src/t3/HostRouter.ts"
import { FakeT3ClientLayer, T3Client } from "../src/t3/T3Client.ts"
import { NodeSqliteLive } from "./NodeSqlite.ts"

export const testSettings: GatewaySettings = {
  environment: "work",
  port: 8788,
  bindHost: "127.0.0.1",
  dbPath: ":memory:",
  trace: "off",
  otlpEndpoint: "http://127.0.0.1:4318/v1/traces",
  serialization: "ndjson",
  t3Origin: "http://127.0.0.1:3773",
  t3McpTokenFile: "/nonexistent",
  t3WsBearerFile: "/nonexistent",
  t3HostProjectId: undefined,
  t3HostThreadId: undefined,
  hostWorkspace: "/nonexistent/host-workspace",
  hostModel: { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
  hostTimeoutMs: 30_000,
  tokenFile: "/nonexistent/token",
  dryRunActions: false,
  hexBin: "/nonexistent",
  hexModel: "parakeet_unified_en",
  hexLanguage: "en",
  kokoroPython: "/nonexistent",
  kokoroModelDir: "/nonexistent",
  hearTimeoutSeconds: 30,
  orchestratorName: "Nova",
  orchestratorAliases: ["nova", "novah", "nova's"],
  // Short, so tests that wait for the floor stay fast.
  announceGapMs: 50,
  demoMode: true
}

export const hostOptions = (overrides: Partial<HostRouterOptions> = {}): HostRouterOptions => ({
  environment: "work",
  hostProjectId: "proj-host",
  hostThreadId: undefined,
  demoMode: true,
  hostWorkspace: "/nonexistent/host-workspace",
  hostModel: { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
  hostTimeoutMs: 2_000,
  ...overrides
})

export interface SentMessage {
  readonly threadId: AgentId
  readonly message: string
  readonly mode: string
}

/** Records every send, and lets a test script the Host thread's reply and wait time. */
export class Recorder {
  readonly sent: Array<SentMessage> = []
  readonly launched: Array<string> = []
  hostReply = '{"action":"host_reply","agentId":null,"message":"","spoken":"Everyone is busy."}'
  hostTimesOut = false
}

export const recordingT3Layer = (recorder: Recorder, environment: Environment = "work") =>
  Layer.effect(
    T3Client,
    Effect.gen(function*() {
      const inner = yield* T3Client
      const hostThreads = yield* Ref.make(new Set<string>())
      const hostReplies = new Map<string, { runId: string; text: string }>()
      return {
        ...inner,
        launchThread: (args) =>
          Effect.gen(function*() {
            recorder.launched.push(args.title)
            const id = yield* inner.launchThread(args)
            if (args.title === HOST_THREAD_TITLE) yield* Ref.update(hostThreads, (s) => new Set(s).add(id))
            return id
          }),
        sendMessage: (args) =>
          Effect.gen(function*() {
            recorder.sent.push({ threadId: args.threadId, message: args.message, mode: args.mode })
            const isHost = (yield* Ref.get(hostThreads)).has(args.threadId)
            if (!isHost) return yield* inner.sendMessage(args)
            const runId = `host-run-${recorder.sent.length}`
            hostReplies.set(args.threadId, { runId, text: recorder.hostReply })
            return { runId }
          }),
        waitForRun: () =>
          Effect.succeed(
            recorder.hostTimesOut ? { status: "running", timedOut: true } : { status: "completed", timedOut: false }
          ),
        readThreadMessages: (threadId, limit) => {
          const reply = hostReplies.get(threadId)
          return reply
            ? Effect.succeed([
              { id: "old", role: "assistant" as const, text: '{"action":"host_reply","spoken":"stale"}', createdAtMs: 0, runId: "older" },
              { id: "new", role: "assistant" as const, text: reply.text, createdAtMs: 1, runId: reply.runId }
            ])
            : inner.readThreadMessages(threadId, limit)
        }
      }
    })
  ).pipe(Layer.provide(FakeT3ClientLayer(environment)))

export const routerLayer = (options: HostRouterOptions, t3: Layer.Layer<T3Client> = FakeT3ClientLayer("work")) =>
  HostRouterLive(options).pipe(
    Layer.provideMerge(PersonaRegistryLive),
    Layer.provideMerge(t3),
    Layer.provideMerge(MemoryGatewayStoreLive)
  )

/** Agent views for every fake thread, with registry personas. */
export const agentsFor = (environment: Environment) =>
  Effect.gen(function*() {
    const t3 = yield* T3Client
    const registry = yield* PersonaRegistry
    const threads = yield* t3.listThreads()
    const personas = yield* registry.assign(threads.map((t) => t.threadId))
    return threads.map((t) => toAgentView(t, environment, personas.get(t.threadId)!))
  })

/** Collects what the hub writes to the speech log. */
export class JournalRecorder {
  readonly entries: Array<SpeechEntry> = []
  readonly layer = Layer.succeed(SpeechJournal, {
    record: (entry) => Effect.sync(() => void this.entries.push(entry))
  })
  of = <E extends SpeechEntry["event"]>(event: E) =>
    this.entries.filter((e): e is Extract<SpeechEntry, { event: E }> => e.event === event)
}

export interface HubLayerOptions {
  readonly transcript?: string
  /** Scripted Host replies; without it the router runs its demo fallback. */
  readonly recorder?: Recorder
  readonly journal?: JournalRecorder
  /** SQLite file for the cluster (deliveries); in memory by default. */
  readonly db?: string
  readonly hearTimeoutSeconds?: number
  readonly settings?: Partial<GatewaySettings>
  readonly stt?: Layer.Layer<Stt>
  readonly tts?: Layer.Layer<Tts>
  /** A T3 client to use instead of the plain fake (ignored when `recorder` is given). */
  readonly t3?: Layer.Layer<T3Client>
  /** Pins the addressing decision (the real `decideAddress` by default). */
  readonly decide?: (input: AddressInput) => AddressDecision
  /** Replaces parts of the real router (the rest is the demo router). */
  readonly router?: (inner: HostRouter["Service"]) => Partial<HostRouter["Service"]>
  readonly briefs?: Layer.Layer<AgentBriefs>
}

/**
 * The real hub with fake STT/TTS/T3 and the real durable deliveries (cluster + workflow) on a
 * Node SQLite database. Cluster timers run on the clock, so use `it.live` (or drive TestClock).
 */
export const hubLayer = (options: HubLayerOptions = {}) => {
  const settings = { ...testSettings, ...options.settings }
  const router = routerLayer(
    hostOptions({ demoMode: options.recorder === undefined }),
    options.recorder ? recordingT3Layer(options.recorder) : options.t3
  )
  const override = options.router
  const routed = override
    ? Layer.effect(HostRouter, Effect.map(HostRouter, (inner) => ({ ...inner, ...override(inner) }))).pipe(
      Layer.provideMerge(router)
    )
    : router
  const decide = options.decide
  return GatewayHubLive.pipe(
    Layer.provide(decide ? Layer.succeed(AddressDecider, decide) : Layer.empty),
    Layer.provideMerge(routed),
    Layer.provideMerge(options.briefs ?? AgentBriefsNone),
    Layer.provideMerge(options.stt ?? FakeSttLive(() => options.transcript ?? "What's George up to?")),
    Layer.provideMerge(options.tts ?? FakeTtsLive),
    Layer.provideMerge(
      DeliveriesLive(options.hearTimeoutSeconds ?? settings.hearTimeoutSeconds).pipe(
        Layer.provide(NodeSqliteLive(options.db ?? ":memory:"))
      )
    ),
    Layer.provideMerge((options.journal ?? new JournalRecorder()).layer),
    Layer.provideMerge(GatewayConfig.layer(settings))
  )
}

/** Forks a listener that collects hub events until `stop` matches one (inclusive). */
export const collectUntil = (
  hub: GatewayHub["Service"],
  stop: (e: GatewayEvent) => boolean,
  into: Array<GatewayEvent>
) =>
  Effect.forkScoped(
    hub.events.pipe(
      Stream.takeUntil(stop),
      Stream.runForEach((e) => Effect.sync(() => void into.push(e)))
    )
  )

/** Polls (on the real clock) until `check` holds, failing after `timeoutMs`. */
export const eventually = <E, R>(check: Effect.Effect<boolean, E, R>, timeoutMs = 5_000) =>
  Effect.gen(function*() {
    const deadline = Date.now() + timeoutMs
    while (!(yield* check)) {
      if (Date.now() > deadline) return yield* Effect.die(new Error("condition not met in time"))
      yield* Effect.sleep("10 millis")
    }
  })

/** Keeps one app subscribed (so presence counts) and sets how present it is. */
export const presentAs = (hub: GatewayHub["Service"], clientId: string, presence: Presence) =>
  Effect.gen(function*() {
    yield* Effect.forkScoped(Stream.runDrain(hub.subscribe(clientId)))
    yield* eventually(Effect.map(hub.setPresence(clientId, presence), (p) => p !== "muted"))
    return yield* hub.setPresence(clientId, presence)
  })
