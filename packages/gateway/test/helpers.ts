import { type AgentId, type Environment } from "@swa/protocol"
import { Effect, Layer, Ref } from "effect"
import { PersonaRegistry, PersonaRegistryLive } from "../src/agents/PersonaRegistry.ts"
import { toAgentView } from "../src/agents/AgentView.ts"
import type { GatewaySettings } from "../src/config/GatewayConfig.ts"
import { MemoryGatewayStoreLive } from "../src/store/GatewayStore.ts"
import { HOST_THREAD_TITLE, HostRouterLive, type HostRouterOptions } from "../src/t3/HostRouter.ts"
import { FakeT3ClientLayer, T3Client } from "../src/t3/T3Client.ts"

export const testSettings: GatewaySettings = {
  environment: "work",
  port: 8788,
  dbPath: ":memory:",
  trace: "off",
  otlpEndpoint: "http://127.0.0.1:4318/v1/traces",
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
