/**
 * The live T3 client against a scripted T3 server (MCP over HTTP + SSE, events/stream, the
 * WebSocket approval RPC). Checks the exact tool names and arguments sent, decoding, the
 * interrupt-then-send rules, session and token recovery, and milestone resume/dedupe.
 * Payload shapes follow the captures from the running T3 server.
 */
import { describe, expect, it } from "@effect/vitest"
import { AgentId, GatewayUnavailable } from "@swa/protocol"
import { Effect, Exit, FileSystem, Fiber, Layer, Stream } from "effect"
import { TestClock } from "effect/testing"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Socket } from "effect/socket"
import { DRY_RUN_HOST_PROJECT_TITLE, DRY_RUN_HOST_THREAD_TITLE } from "../src/t3/T3Client.ts"
import {
  answerForQuestion,
  DryRunT3ClientLayer,
  DryRunT3ClientLayerWith,
  FakeT3ClientLayer,
  LiveT3ClientLayerWith,
  T3Client,
  type T3MilestoneEvent,
  UNKNOWN_REQUEST_ID
} from "../src/t3/T3Client.ts"
import { HOST_PROJECT_TITLE, HOST_THREAD_TITLE } from "../src/t3/HostRouter.ts"

const THREAD = "mcp:launch:341035ec04d816b1221e29057f285a0d8b56ad34428905082c5ebfb9ca3a6000"
const RUN = `run:thread:${encodeURIComponent(THREAD)}:ordinal:2`
const PROJECT = "f1960d31-6e82-45e2-bfc5-914a347fb828"

type ToolReply =
  | { readonly structured: unknown }
  | { readonly error: { readonly code: string; readonly message: string } }
  | { readonly text: string }
  | { readonly status: number }

interface ToolCall {
  readonly name: string
  readonly args: Record<string, unknown>
}

const encoder = new TextEncoder()
const sse = (messages: ReadonlyArray<unknown>) =>
  messages.map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`).join("")

/** A scripted event stream connection: frames to send, then optionally stay open. */
interface StreamScript {
  readonly frames: ReadonlyArray<unknown>
  readonly stayOpen: boolean
  readonly gate?: Promise<void>
}

class FakeT3Server {
  readonly toolCalls: Array<ToolCall> = []
  readonly streamRequests: Array<{ readonly name: string; readonly params: Record<string, unknown> }> = []
  readonly wsFrames: Array<Record<string, unknown>> = []
  readonly wsUrls: Array<string> = []
  readonly authHeaders: Array<string> = []
  initializeCount = 0
  session = "sess-1"
  validToken = "tok-1"
  tools: Record<string, (args: Record<string, unknown>, n: number) => ToolReply> = {}
  streams: Record<string, Array<StreamScript>> = {}
  wsExit: Record<string, unknown> = { _tag: "Success", value: { sequence: 1 } }
  /** Real milliseconds each tool reply waits (so calls in flight together overlap). */
  toolDelayMs = 0
  private toolCounts = new Map<string, number>()

  readonly client = HttpClient.make((request) =>
    Effect.promise(async () => {
      const body = request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : null
      if (this.toolDelayMs > 0 && body?.method === "tools/call") await new Promise((r) => setTimeout(r, this.toolDelayMs))
      return HttpClientResponse.fromWeb(request, this.handle(request.url, request.headers, body))
    })
  )

  private handle(url: string, headers: Record<string, string>, body: any): Response {
    const auth = headers["authorization"] ?? ""
    this.authHeaders.push(auth)
    if (auth !== `Bearer ${this.validToken}`) return new Response("unauthorized", { status: 401 })
    if (url.endsWith("/api/auth/websocket-ticket/rpc")) {
      return Response.json({ ticket: "ticket-1" })
    }
    if (body?.method === "initialize") {
      this.initializeCount++
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "t3" } } }),
        { headers: { "content-type": "application/json", "mcp-session-id": this.session } }
      )
    }
    if (body?.method === "notifications/initialized") return new Response(null, { status: 202 })
    if (body?.method === "events/stream") {
      const name = String(body.params.name)
      this.streamRequests.push({ name, params: body.params })
      const script = this.streams[name]?.shift() ?? { frames: [], stayOpen: true }
      let sent = false
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (sent) {
              if (!script.stayOpen) controller.close()
              else await new Promise(() => {})
              return
            }
            sent = true
            if (script.gate) await script.gate
            controller.enqueue(encoder.encode(sse(script.frames)))
          }
        }),
        { headers: { "content-type": "text/event-stream" } }
      )
    }
    if (body?.method === "tools/call") {
      if (headers["mcp-session-id"] !== this.session) return new Response("unknown session", { status: 404 })
      const name = String(body.params.name)
      const args = body.params.arguments as Record<string, unknown>
      this.toolCalls.push({ name, args })
      const n = (this.toolCounts.get(name) ?? 0) + 1
      this.toolCounts.set(name, n)
      const handler = this.tools[name]
      const reply: ToolReply = handler ? handler(args, n) : { structured: {} }
      if ("status" in reply) return new Response("nope", { status: reply.status })
      const result = "structured" in reply
        ? { content: [{ type: "text", text: JSON.stringify(reply.structured) }], structuredContent: reply.structured }
        : "text" in reply
        ? { content: [{ type: "text", text: reply.text }] }
        : {
          isError: true,
          content: [{
            type: "text",
            text: JSON.stringify({ _tag: "OrchestratorMcpFailure", code: reply.error.code, message: reply.error.message })
          }]
        }
      // Tool replies arrive as SSE, like the running server's.
      return new Response(sse([{ jsonrpc: "2.0", id: body.id, result }]), {
        headers: { "content-type": "text/event-stream" }
      })
    }
    return new Response("not found", { status: 404 })
  }

  /** A fake WebSocket that answers `orchestration.dispatchCommand` with `wsExit`. */
  readonly webSocket: Socket.WebSocketConstructor["Service"] = (url) => {
    this.wsUrls.push(url)
    const listeners = new Map<string, Array<(e: any) => void>>()
    const emit = (type: string, event: any) => {
      for (const l of listeners.get(type) ?? []) l(event)
    }
    const ws = {
      readyState: 0,
      addEventListener: (type: string, l: (e: any) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), l])
      },
      removeEventListener: (type: string, l: (e: any) => void) => {
        listeners.set(type, (listeners.get(type) ?? []).filter((x) => x !== l))
      },
      close: () => {
        ws.readyState = 3
      },
      send: (data: string | Uint8Array) => {
        const frame = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data))
        this.wsFrames.push(frame)
        queueMicrotask(() => emit("message", { data: JSON.stringify([{ _tag: "Exit", requestId: frame.id, exit: this.wsExit }]) }))
      }
    }
    setTimeout(() => {
      ws.readyState = 1
      emit("open", {})
    }, 0)
    return ws as unknown as globalThis.WebSocket
  }

  callsOf = (name: string) => this.toolCalls.filter((c) => c.name === name).map((c) => c.args)
}

const tokenFiles: Record<string, string> = {}

const liveLayer = (server: FakeT3Server) => {
  tokenFiles["/t3/mcp-token"] = `${server.validToken}\n`
  tokenFiles["/t3/ws-bearer"] = server.validToken
  return LiveT3ClientLayerWith({ origin: "http://t3.test:3773", mcpTokenFile: "/t3/mcp-token", wsBearerFile: "/t3/ws-bearer" }).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, server.client)),
    Layer.provide(FileSystem.layerNoop({
      exists: (path) => Effect.succeed(path in tokenFiles),
      readFileString: (path) => Effect.succeed(tokenFiles[path] ?? "")
    })),
    Layer.provide(Layer.succeed(Socket.WebSocketConstructor, server.webSocket))
  )
}

const threadListItem = (patch: Record<string, unknown> = {}) => ({
  threadId: THREAD,
  projectId: PROJECT,
  title: "SWA smoke probe",
  link: null,
  createdBy: "agent",
  creationSource: "mcp",
  status: "completed",
  latestRunId: RUN,
  providerInstanceId: "claudeAgent",
  model: "claude-haiku-5-5",
  runtimeMode: "approval-required",
  interactionMode: "default",
  linkedPullRequest: null,
  settled: true,
  settledAt: "2026-12-10T18:16:18.448Z",
  snoozed: false,
  snoozedUntil: null,
  waitingForInput: false,
  parentThreadId: null,
  relationshipToParent: null,
  itemCount: 9,
  createdAt: "2026-12-10T18:15:44.054Z",
  updatedAt: "2026-12-10T18:16:18.448Z",
  ...patch
})

const threadRead = (threadPatch: Record<string, unknown> = {}, items: ReadonlyArray<unknown> = []) => ({
  thread: {
    ...threadListItem(),
    activeRunId: null,
    archived: false,
    pendingRequestCount: 0,
    runCount: 2,
    ...threadPatch
  },
  recentRuns: [],
  items,
  nextPosition: null,
  hasMore: false,
  earlierPosition: null
})

const projectList = {
  projects: [{
    id: PROJECT,
    title: "speakwithagents",
    workspaceRoot: "/w/speakwithagents",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "x",
    updatedAt: "x",
    deletedAt: null
  }],
  nextCursor: null
}

const sendOut = (patch: Record<string, unknown> = {}) => ({
  threadId: THREAD,
  link: null,
  messageId: "m1",
  runId: RUN,
  taskId: null,
  status: "running",
  delivery: "started",
  ...patch
})

const NO_RUNNING_TURN = {
  error: {
    code: "thread_not_sendable",
    message:
      `Thread ${THREAD} has no running turn that can be restarted. Send with mode: "auto" or "queue" to start a new turn there.`
  }
}

const failureReason = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) return null
  const fail = exit.cause.reasons.find((r) => r._tag === "Fail")
  return fail && fail._tag === "Fail" && fail.error instanceof GatewayUnavailable ? fail.error.reason : null
}

const APPROVAL_REQ = "runtime-request:provider:claudeAgent:native-request:toolu_01Write:5cc3df22"

/** Activity like T3's capture: a Write call waiting on its approval, one per request id. */
const approvalActivity = (requestIds: ReadonlyArray<string>) =>
  requestIds.flatMap((requestId, i) => [
    {
      position: 2 * i + 2,
      itemId: `turn-item:provider:claudeAgent:native-item:toolu_01Write${i || ""}`,
      runId: RUN,
      type: "file_change",
      status: "running",
      title: null,
      text: "/w/scratch/.claude/swa-smoke.txt",
      updatedAt: "2026-12-12T04:55:01.641Z"
    },
    {
      position: 2 * i + 3,
      itemId: `turn-item:runtime-request:${encodeURIComponent(requestId)}`,
      runId: RUN,
      type: "approval_request",
      status: "waiting",
      title: null,
      text: ".claude/swa-smoke.txt\nClaude requested permissions to edit /w/scratch/.claude/swa-smoke.txt which is a sensitive file.",
      updatedAt: "2026-12-12T04:55:01.652Z"
    }
  ])

describe("live T3 client: tool calls", () => {
  it.effect("lists threads with project names, newest first, mapping status and pending", () => {
    const server = new FakeT3Server()
    server.tools.t3_project_list = () => ({ structured: projectList })
    server.tools.t3_thread_list = () => ({
      structured: {
        projectId: null,
        currentThreadId: null,
        threads: [threadListItem({ status: "running", settled: false }), threadListItem({ threadId: "thread:subagent:x", parentThreadId: THREAD })],
        nextCursor: null,
        total: 2
      }
    })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const threads = yield* t3.listThreads()
      expect(server.callsOf("t3_thread_list")).toEqual([{ allProjects: true, limit: 100 }])
      expect(threads[0]).toMatchObject({
        threadId: THREAD,
        projectId: PROJECT,
        projectName: "speakwithagents",
        status: "working",
        pending: null,
        settled: false,
        archived: false,
        parentThreadId: null,
        latestRunId: RUN,
        updatedAtMs: Date.parse("2026-12-10T18:16:18.448Z")
      })
      expect(threads[1]?.parentThreadId).toBe(THREAD)
      // Project names are cached between listings.
      yield* t3.listThreads({ projectId: PROJECT, titleContains: "SWA" })
      expect(server.callsOf("t3_thread_list")[1]).toEqual({ projectId: PROJECT, titleContains: "SWA", limit: 100 })
      expect(server.callsOf("t3_project_list")).toHaveLength(1)
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("reads messages with full text (maxCharsPerItem) and keeps run ids", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_read = () => ({
      structured: threadRead({}, [
        { position: 0, itemId: "i0", runId: RUN, type: "user_message", status: "completed", title: null, text: "hi", textTruncated: false, updatedAt: "2026-12-10T18:15:44.055Z" },
        { position: 1, itemId: "i1", runId: RUN, type: "command_execution", status: "completed", title: null, text: "$ ls", textTruncated: false, updatedAt: "2026-12-10T18:15:45.000Z" },
        { position: 2, itemId: "i2", runId: RUN, type: "assistant_message", status: "completed", title: null, text: "ok", textTruncated: false, updatedAt: "2026-12-10T18:15:52.885Z" }
      ])
    })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const msgs = yield* t3.readThreadMessages(AgentId.make(THREAD), 8)
      expect(server.callsOf("t3_thread_read")).toEqual([
        { threadId: THREAD, view: "messages", limit: 8, maxCharsPerItem: 20_000 }
      ])
      expect(msgs.map((m) => [m.role, m.text, m.runId])).toEqual([["user", "hi", RUN], ["assistant", "ok", RUN]])
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("reads the activity view capped and oldest first, every item kind kept", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_read = () => ({
      // T3 lists the newest first.
      structured: threadRead({}, [
        { position: 2, itemId: "i2", runId: RUN, type: "command_execution", status: "running", title: null, text: "$ bun test", textTruncated: false, updatedAt: "2026-12-10T18:15:52.885Z" },
        { position: 1, itemId: "i1", runId: RUN, type: "reasoning", status: "completed", title: "Thinking", text: "I'm checking the tests.", textTruncated: false, updatedAt: "2026-12-10T18:15:45.000Z" },
        { position: 0, itemId: "i0", runId: null, type: "user_message", status: "completed", title: null, text: "fix it", textTruncated: false, updatedAt: "2026-12-10T18:15:44.055Z" }
      ])
    })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const items = yield* t3.readThreadActivity(AgentId.make(THREAD), { limit: 500, maxChars: 300 })
      expect(server.callsOf("t3_thread_read")).toEqual([{ threadId: THREAD, view: "activity", limit: 100, maxCharsPerItem: 300 }])
      expect(items.map((i) => [i.position, i.type, i.runId])).toEqual([
        [0, "user_message", null],
        [1, "reasoning", RUN],
        [2, "command_execution", RUN]
      ])
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("launches with project, model, mode and a client request id; scratch launches omit the project", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_launch = () => ({
      structured: { threadId: THREAD, link: null, projectId: PROJECT, modelSelection: { model: "claude-haiku-5-5" }, runId: RUN, status: "running" }
    })
    // The project has no default model (like a Scratch folder): T3 would refuse a launch without one.
    server.tools.t3_project_list = () => ({ structured: projectList })
    server.tools.t3_thread_list = () => ({
      structured: { threads: [threadListItem({ providerInstanceId: "claudeAgent", model: "claude-sonnet-5" })] }
    })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const id = yield* t3.launchThread({
        projectId: PROJECT,
        title: "[SpeakWithAgents Host]",
        message: "hello",
        modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
        runtimeMode: "approval-required"
      })
      expect(id).toBe(THREAD)
      yield* t3.launchThread({ projectId: PROJECT, title: "SWA smoke x", message: "hi", scratch: true })
      const [first, second] = server.callsOf("t3_thread_launch")
      expect(first).toMatchObject({
        projectId: PROJECT,
        title: "[SpeakWithAgents Host]",
        modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" },
        runtimeMode: "approval-required",
        interactionMode: "default",
        message: "hello"
      })
      expect(String(first?.clientRequestId)).toMatch(/^swa-[0-9a-f-]{36}$/)
      expect(second).toMatchObject({
        scratch: true,
        title: "SWA smoke x",
        // No model given and no project default: the model the project's latest thread runs.
        modelSelection: { instanceId: "claudeAgent", model: "claude-sonnet-5" }
      })
      expect(server.callsOf("t3_thread_list")).toEqual([{ projectId: PROJECT, limit: 20 }])
      expect(second).not.toHaveProperty("projectId")
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("creates a project, then sets its default model (T3 rejects a model on create)", () => {
    const server = new FakeT3Server()
    server.tools.t3_project_create = (args) =>
      "defaultModelSelection" in args
        ? { error: { code: "invalid_request", message: "Creating a project does not set its default model; set defaultModelSelection afterwards with t3_project_update." } }
        : { structured: { id: "p-host", title: "SpeakWithAgents Host", workspaceRoot: "/h" } }
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const id = yield* t3.createProject({
        title: "SpeakWithAgents Host",
        workspaceRoot: "/h",
        defaultModelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" }
      })
      expect(id).toBe("p-host")
      expect(server.callsOf("t3_project_create")).toEqual([{
        title: "SpeakWithAgents Host",
        workspaceRoot: "/h",
        createWorkspaceRootIfMissing: true
      }])
      expect(server.callsOf("t3_project_update")).toEqual([
        { projectId: "p-host", defaultModelSelection: { instanceId: "claudeAgent", model: "claude-haiku-5-5" } }
      ])
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("waits in 45 s slices until the run leaves the running states", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_wait = (_a, n) => ({
      structured: n < 3
        ? { threadId: THREAD, runId: RUN, status: "running", timedOut: true }
        : { threadId: THREAD, runId: RUN, status: "completed", timedOut: false }
    })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const out = yield* t3.waitForRun({ threadId: AgentId.make(THREAD), runId: RUN, timeoutMs: 120_000 })
      expect(out).toEqual({ status: "completed", timedOut: false })
      expect(server.callsOf("t3_thread_wait")[0]).toEqual({ threadId: THREAD, runId: RUN, timeoutMs: 45_000 })
      expect(server.callsOf("t3_thread_wait")).toHaveLength(3)
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("interrupts with a reason capped at T3's 2000 characters", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_interrupt = () => ({ structured: { threadId: THREAD, runId: RUN, status: "interrupt_requested" } })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      yield* t3.interruptThread(AgentId.make(THREAD), "x".repeat(3000))
      expect(String(server.callsOf("t3_thread_interrupt")[0]?.reason)).toHaveLength(2000)
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("answers a question by question id, mapping a spoken option to its value", () => {
    const server = new FakeT3Server()
    const REQ = "runtime-request:provider:claudeAgent:native-request:toolu_01:a8ad"
    server.tools.t3_pending_request = (args) =>
      args.action === "read"
        ? {
          structured: {
            requestId: REQ,
            questions: [{
              id: "q-color",
              header: "Color",
              question: "Do you prefer red or blue?",
              options: [{ label: "Red", description: "warm" }, { label: "Blue", description: "cool", value: "blue" }]
            }]
          }
        }
        : { structured: { sequence: 879144 } }
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      yield* t3.answerQuestion({ threadId: AgentId.make(THREAD), requestId: REQ, answer: "Let's go with blue please" })
      expect(server.callsOf("t3_pending_request")).toEqual([
        { action: "read", threadId: THREAD, requestId: REQ },
        { action: "respond", threadId: THREAD, requestId: REQ, answers: { "q-color": "blue" } }
      ])
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("a request with several questions is answered one question at a time, then sent together", () => {
    const server = new FakeT3Server()
    const questions = [
      { id: "q1", header: "Ship", question: "Ship it?", options: [{ label: "Yes", description: "y" }, { label: "No", description: "n" }] },
      { id: "q2", header: "Name", question: "What should the release be called?", options: [] }
    ]
    server.tools.t3_thread_read = () => ({
      structured: threadRead({ status: "waiting", pendingRequestCount: 1, pendingQuestionRequestIds: ["req-2q"] })
    })
    server.tools.t3_project_list = () => ({ structured: projectList })
    server.tools.t3_pending_request = (args) =>
      args.action === "read" ? { structured: { requestId: "req-2q", questions } } : { structured: { sequence: 1 } }
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const thread = AgentId.make(THREAD)
      expect((yield* t3.getThread(thread)).pending?.summary).toBe("Ship it?")
      // The first answer is kept, not sent; the gateway now shows (and asks) the second question.
      const first = yield* t3.answerQuestion({ threadId: thread, requestId: "req-2q", answer: "yes" })
      expect(first._tag).toBe("Next")
      if (first._tag !== "Next") return
      expect(first.next).toMatchObject({ questionId: "q2", freeText: true, index: 2, total: 2 })
      expect(first.next.pending.summary).toBe("What should the release be called?")
      expect(server.callsOf("t3_pending_request").filter((c) => c.action === "respond")).toEqual([])
      expect((yield* t3.getThread(thread)).pending?.summary).toBe("What should the release be called?")
      expect((yield* t3.currentQuestion({ threadId: thread, requestId: "req-2q" }))?.index).toBe(2)
      // The second question has no options: any words answer it, and then all are sent at once.
      const last = yield* t3.answerQuestion({ threadId: thread, requestId: "req-2q", answer: "Autumn launch" })
      expect(last._tag).toBe("Sent")
      expect(server.callsOf("t3_pending_request").filter((c) => c.action === "respond")).toEqual([
        { action: "respond", threadId: THREAD, requestId: "req-2q", answers: { q1: "Yes", q2: "Autumn launch" } }
      ])
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("an answer for a question already answered is not filed under the next one, even two at once", () => {
    const server = new FakeT3Server()
    const questions = [
      { id: "q1", header: "A", question: "Red or blue?", options: [{ label: "Red", description: "r" }, { label: "Blue", description: "b" }] },
      { id: "q2", header: "B", question: "What name?", options: [] }
    ]
    server.tools.t3_thread_read = () => ({
      structured: threadRead({ status: "waiting", pendingRequestCount: 1, pendingQuestionRequestIds: ["req-r"] })
    })
    server.tools.t3_project_list = () => ({ structured: projectList })
    server.tools.t3_pending_request = (args) =>
      args.action === "read" ? { structured: { requestId: "req-r", questions } } : { structured: { sequence: 1 } }
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const thread = AgentId.make(THREAD)
      yield* t3.getThread(thread)
      // Each read takes a moment, so the two answers below are in flight together.
      server.toolDelayMs = 20
      // Two devices hear one question and both answer it at once: one answer takes q1, the
      // other finds q1 answered and is applied to nothing (q2 is asked again, not answered).
      const both = yield* Effect.all([
        t3.answerQuestion({ threadId: thread, requestId: "req-r", answer: "red", questionId: "q1" }),
        t3.answerQuestion({ threadId: thread, requestId: "req-r", answer: "blue", questionId: "q1" })
      ], { concurrency: "unbounded" })
      expect(both.map((o) => o._tag).sort()).toEqual(["Next", "NotCurrent"])
      const stale = both.find((o) => o._tag === "NotCurrent")
      expect(stale?._tag === "NotCurrent" ? stale.current?.questionId : null).toBe("q2")
      expect((yield* t3.currentQuestion({ threadId: thread, requestId: "req-r" }))?.questionId).toBe("q2")
      // Words meant for q1 that arrive after it was answered (talking over "Next question"): nothing is filed.
      const late = yield* t3.answerQuestion({ threadId: thread, requestId: "req-r", answer: "Paper Lantern", questionId: "q1" })
      expect(late._tag).toBe("NotCurrent")
      expect(server.callsOf("t3_pending_request").filter((c) => c.action === "respond")).toEqual([])
      // The answer to q2, heard as q2, sends both.
      expect((yield* t3.answerQuestion({ threadId: thread, requestId: "req-r", answer: "Paper Lantern", questionId: "q2" }))._tag)
        .toBe("Sent")
      const sent = server.callsOf("t3_pending_request").filter((c) => c.action === "respond")
      expect(sent).toHaveLength(1)
      expect((sent[0]!.answers as Record<string, string>).q2).toBe("Paper Lantern")
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("kept answers go when the request does: it starts again from the first question", () => {
    const server = new FakeT3Server()
    let waiting = true
    const questions = [
      { id: "q1", header: "A", question: "Red or blue?", options: [{ label: "Red", description: "r" }, { label: "Blue", description: "b" }] },
      { id: "q2", header: "B", question: "Big or small?", options: [{ label: "Big", description: "b" }, { label: "Small", description: "s" }] }
    ]
    server.tools.t3_thread_read = () => ({
      structured: threadRead(
        waiting
          ? { status: "waiting", pendingRequestCount: 1, pendingQuestionRequestIds: ["req-x"] }
          : { status: "idle", pendingRequestCount: 0 }
      )
    })
    server.tools.t3_project_list = () => ({ structured: projectList })
    server.tools.t3_pending_request = (args) =>
      args.action === "read" ? { structured: { requestId: "req-x", questions } } : { structured: { sequence: 1 } }
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const thread = AgentId.make(THREAD)
      yield* t3.getThread(thread)
      // "not red" names no option: nothing is kept, the same question stays.
      expect(failureReason(yield* Effect.exit(t3.answerQuestion({ threadId: thread, requestId: "req-x", answer: "not red" }))))
        .toContain("no_matching_option")
      expect((yield* t3.currentQuestion({ threadId: thread, requestId: "req-x" }))?.index).toBe(1)
      yield* t3.answerQuestion({ threadId: thread, requestId: "req-x", answer: "blue" })
      expect((yield* t3.currentQuestion({ threadId: thread, requestId: "req-x" }))?.index).toBe(2)
      // Answered in T3 (or withdrawn): the listing no longer shows it waiting.
      waiting = false
      expect((yield* t3.getThread(thread)).pending).toBeNull()
      expect((yield* t3.currentQuestion({ threadId: thread, requestId: "req-x" }))?.index).toBe(1)
      expect(server.callsOf("t3_pending_request").filter((c) => c.action === "respond")).toEqual([])
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("an answer that names no option (or negates it) is not sent", () => {
    const server = new FakeT3Server()
    server.tools.t3_pending_request = (args) =>
      args.action === "read"
        ? {
          structured: {
            requestId: "req-c",
            questions: [{ id: "q", header: "Color", question: "Red or blue?", options: [{ label: "Red", description: "r" }, { label: "Blue", description: "b" }] }]
          }
        }
        : { structured: { sequence: 1 } }
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      for (const answer of ["green", "not red"]) {
        const exit = yield* Effect.exit(t3.answerQuestion({ threadId: AgentId.make(THREAD), requestId: "req-c", answer }))
        expect(failureReason(exit)).toContain("no_matching_option")
      }
      expect(server.callsOf("t3_pending_request").filter((c) => c.action === "respond")).toEqual([])
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("reads a pending request from JSON text when T3 sends no structured content", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_read = () => ({
      structured: threadRead({ status: "waiting", pendingRequestCount: 1, pendingQuestionRequestIds: ["req-q"] })
    })
    server.tools.t3_project_list = () => ({ structured: projectList })
    server.tools.t3_pending_request = () => ({
      text: JSON.stringify({
        requestId: "req-q",
        questions: [{ id: "q1", header: "Pick", question: "Red or blue?", options: [{ label: "Red", description: "r" }, { label: "Blue", description: "b" }] }]
      })
    })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const t = yield* t3.getThread(AgentId.make(THREAD))
      expect(t.status).toBe("waiting")
      expect(t.pending).toMatchObject({ requestId: "req-q", kind: "user_input", summary: "Red or blue?", options: ["Red", "Blue"] })
      // The question id came from the thread read, so no list call was needed.
      expect(server.callsOf("t3_pending_request")).toEqual([{ action: "read", threadId: THREAD, requestId: "req-q" }])
    }).pipe(Effect.provide(liveLayer(server)))
  })
  it.effect("describes an approval from the thread's activity, taking its request id from the same item", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_read = (args) =>
      args.view === "activity"
        ? { structured: threadRead({ status: "waiting" }, approvalActivity([APPROVAL_REQ])) }
        : { structured: threadRead({ status: "waiting", pendingRequestCount: 1, pendingQuestionRequestIds: [] }) }
    server.tools.t3_project_list = () => ({ structured: projectList })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const t = yield* t3.getThread(AgentId.make(THREAD))
      expect(t.status).toBe("waiting")
      expect(t.pending).toMatchObject({
        requestId: APPROVAL_REQ,
        kind: "approval",
        summary: "Wants to write a file in the .claude folder",
        options: []
      })
      expect(t.pending?.detail).toContain("which is a sensitive file")
      expect(server.callsOf("t3_thread_read")[1]).toEqual({
        threadId: THREAD,
        view: "activity",
        limit: 40,
        maxCharsPerItem: 1000
      })
      // Described once: the next listing reuses it without reading the activity again.
      yield* t3.getThread(AgentId.make(THREAD))
      expect(server.callsOf("t3_thread_read").filter((c) => c.view === "activity")).toHaveLength(1)
      // The id came from the item that was described, so answering it goes to T3.
      yield* t3.respondApproval({ threadId: AgentId.make(THREAD), requestId: APPROVAL_REQ, decision: "decline" })
      expect(server.wsFrames[0]).toMatchObject({ payload: { requestId: APPROVAL_REQ, decision: "decline" } })
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("with two approvals waiting and no id announced, neither is guessed", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_read = (args) =>
      args.view === "activity"
        ? { structured: threadRead({ status: "waiting" }, approvalActivity([APPROVAL_REQ, `${APPROVAL_REQ}-2`])) }
        : { structured: threadRead({ status: "waiting", pendingRequestCount: 2, pendingQuestionRequestIds: [] }) }
    server.tools.t3_project_list = () => ({ structured: projectList })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const t = yield* t3.getThread(AgentId.make(THREAD))
      expect(t.pending).toMatchObject({ requestId: UNKNOWN_REQUEST_ID, kind: "approval", summary: "Waiting for your input" })
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("an activity read that fails leaves the placeholder", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_read = (args) =>
      args.view === "activity"
        ? { error: { code: "internal", message: "boom" } }
        : { structured: threadRead({ status: "waiting", pendingRequestCount: 1, pendingQuestionRequestIds: [] }) }
    server.tools.t3_project_list = () => ({ structured: projectList })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const t = yield* t3.getThread(AgentId.make(THREAD))
      expect(t.pending).toMatchObject({ requestId: UNKNOWN_REQUEST_ID, kind: "approval", summary: "Waiting for your input" })
    }).pipe(Effect.provide(liveLayer(server)))
  })
})

describe("live T3 client: speaking to a busy agent interrupts it", () => {
  it.effect("a running turn is restarted by T3 itself in one call", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_send = () => ({ structured: sendOut({ delivery: "restarted" }) })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const out = yield* t3.sendMessage({ threadId: AgentId.make(THREAD), message: "change of plan", mode: "restart" })
      expect(out.runId).toBe(RUN)
      expect(server.toolCalls.map((c) => [c.name, c.args.mode])).toEqual([["t3_thread_send", "restart"]])
      expect(server.callsOf("t3_thread_send")[0]).toMatchObject({ threadId: THREAD, message: "change of plan" })
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("an idle thread (no running turn) gets a plain new turn", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_send = (args) => (args.mode === "restart" ? NO_RUNNING_TURN : { structured: sendOut() })
    server.tools.t3_thread_interrupt = () => ({ structured: { threadId: THREAD, runId: null, status: "no_active_run" } })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      yield* t3.sendMessage({ threadId: AgentId.make(THREAD), message: "hello", mode: "restart" })
      expect(server.toolCalls.map((c) => [c.name, c.args.mode ?? null])).toEqual([
        ["t3_thread_send", "restart"],
        ["t3_thread_interrupt", null],
        ["t3_thread_send", "auto"]
      ])
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("a thread busy in a way T3 cannot restart (waiting on an approval) is interrupted, then the message is queued", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_send = (args) => (args.mode === "restart" ? NO_RUNNING_TURN : { structured: sendOut({ delivery: "queued", status: "queued" }) })
    server.tools.t3_thread_interrupt = () => ({ structured: { threadId: THREAD, runId: RUN, status: "interrupt_requested" } })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      yield* t3.sendMessage({ threadId: AgentId.make(THREAD), message: "stop that, do this", mode: "restart" })
      expect(server.toolCalls.map((c) => [c.name, c.args.mode ?? null])).toEqual([
        ["t3_thread_send", "restart"],
        ["t3_thread_interrupt", null],
        ["t3_thread_send", "queue"]
      ])
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("other thread_not_sendable errors (archived thread) are reported, not retried", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_send = () => ({ error: { code: "thread_not_sendable", message: `Thread ${THREAD} is archived.` } })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const exit = yield* Effect.exit(t3.sendMessage({ threadId: AgentId.make(THREAD), message: "x", mode: "restart" }))
      expect(failureReason(exit)).toBe(`T3 t3_thread_send failed (thread_not_sendable): Thread ${THREAD} is archived.`)
      expect(server.callsOf("t3_thread_interrupt")).toEqual([])
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("a fresh-context send (the Host) goes out as one call", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_send = () => ({ structured: sendOut({ delivery: "queued" }) })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      yield* t3.sendMessage({ threadId: AgentId.make(THREAD), message: "prompt", mode: "restart", freshContext: true })
      expect(server.callsOf("t3_thread_send")).toHaveLength(1)
      expect(server.callsOf("t3_thread_send")[0]).toMatchObject({ mode: "restart", freshContext: true })
    }).pipe(Effect.provide(liveLayer(server)))
  })
})

describe("live T3 client: recovery and errors", () => {
  it.effect("re-initializes the MCP session when T3 restarted (404)", () => {
    const server = new FakeT3Server()
    server.tools.t3_project_list = () => ({ structured: projectList })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      yield* t3.listProjects()
      server.session = "sess-2" // T3 restarted: the old session id is unknown now
      const projects = yield* t3.listProjects()
      expect(projects).toEqual([{ projectId: PROJECT, name: "speakwithagents", path: "/w/speakwithagents" }])
      expect(server.initializeCount).toBe(2)
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("picks up a rotated token after a 401", () => {
    const server = new FakeT3Server()
    server.tools.t3_project_list = () => ({ structured: projectList })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      yield* t3.listProjects()
      server.validToken = "tok-2"
      tokenFiles["/t3/mcp-token"] = "tok-2\n"
      yield* t3.listProjects()
      expect(server.authHeaders.at(-1)).toBe("Bearer tok-2")
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("reports a T3 tool failure with its code and message", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_read = () => ({ error: { code: "thread_not_found", message: "Thread x was not found." } })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const exit = yield* Effect.exit(t3.getThread(AgentId.make("x")))
      expect(failureReason(exit)).toBe("T3 t3_thread_read failed (thread_not_found): Thread x was not found.")
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("reports a payload that does not decode as a typed error naming the tool", () => {
    const server = new FakeT3Server()
    server.tools.t3_thread_list = () => ({ structured: { threads: [{ threadId: 42 }] } })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const exit = yield* Effect.exit(t3.listThreads())
      expect(failureReason(exit)).toMatch(/^T3 t3_thread_list returned an unexpected payload: /)
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("an approval with an id nobody saw fails clearly instead of sending a made-up id", () => {
    const server = new FakeT3Server()
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const exit = yield* Effect.exit(
        t3.respondApproval({ threadId: AgentId.make(THREAD), requestId: UNKNOWN_REQUEST_ID, decision: "accept" })
      )
      expect(failureReason(exit)).toContain("unknown_request")
      expect(server.wsFrames).toEqual([])
    }).pipe(Effect.provide(liveLayer(server)))
  })
})

const milestoneFrame = (name: string, cursor: string, data: Record<string, unknown>, eventId = `evt_${cursor}`) => ({
  jsonrpc: "2.0",
  method: "notifications/events/event",
  params: { eventId, name, timestamp: "2026-12-10T18:18:42.878Z", data: { id: `${name}:${cursor}`, ...data }, cursor }
})
const activeFrame = (cursor: string) => ({
  jsonrpc: "2.0",
  method: "notifications/events/active",
  params: { cursor, truncated: false, heartbeatMs: 15000 }
})
const settled = (runId: string, occurredAt = "2026-12-10T18:18:42.878Z") => ({
  occurredAt,
  projectId: PROJECT,
  threadId: THREAD,
  parentThreadId: null,
  actor: { type: "agent", id: "claudeAgent" },
  isSubagentChild: false,
  type: "thread.run_settled",
  runId,
  outcome: "completed"
})

describe("live T3 client: milestones", () => {
  it.effect("delivers each milestone once across a reconnect and resumes from the last cursor", () => {
    const server = new FakeT3Server()
    let open!: () => void
    const gate = new Promise<void>((resolve) => (open = resolve))
    server.streams["thread.run_settled"] = [
      { frames: [activeFrame("e1.1"), milestoneFrame("thread.run_settled", "e1.2", settled("run-a"))], stayOpen: false, gate },
      {
        frames: [
          activeFrame("e1.2"),
          milestoneFrame("thread.run_settled", "e1.2", settled("run-a")), // replayed: same event id
          { jsonrpc: "2.0", method: "notifications/events/event", params: { eventId: "evt_bad", cursor: "e1.3", data: { nope: true } } },
          milestoneFrame("thread.run_settled", "e1.4", settled("run-b"))
        ],
        stayOpen: true
      }
    ]
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const got: Array<T3MilestoneEvent> = []
      const fiber = yield* t3.milestones.pipe(
        Stream.take(2),
        Stream.runForEach((m) => Effect.sync(() => void got.push(m))),
        Effect.forkChild
      )
      yield* Effect.yieldNow
      open()
      // Let the first connection end, then move past the reconnect pause.
      for (let i = 0; i < 20 && server.streamRequests.filter((r) => r.name === "thread.run_settled").length < 2; i++) {
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 5)))
        yield* TestClock.adjust("1 second")
      }
      yield* Fiber.join(fiber)
      expect(got).toEqual([
        { _tag: "RunSettled", threadId: THREAD, runId: "run-a", outcome: "completed" },
        { _tag: "RunSettled", threadId: THREAD, runId: "run-b", outcome: "completed" }
      ])
      const requests = server.streamRequests.filter((r) => r.name === "thread.run_settled")
      // The first connect replays what T3 kept while the gateway was down (settled runs: 6 h).
      expect(requests[0]?.params).toMatchObject({ cursor: "swa-bootstrap.0", maxAgeMs: 21_600_000 })
      expect(requests[1]?.params.cursor).toBe("e1.2")
      expect(requests[1]?.params).not.toHaveProperty("maxAgeMs")
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("bootstraps pending requests from T3's kept milestones and marks them as replays", () => {
    const server = new FakeT3Server()
    const REQ = "runtime-request:provider:claudeAgent:approval-1"
    server.streams["thread.needs_input"] = [{
      frames: [
        activeFrame("e2.0"),
        milestoneFrame("thread.needs_input", "e2.1", {
          occurredAt: "1969-12-31T23:59:00.000Z", // before this gateway started
          projectId: PROJECT,
          threadId: THREAD,
          parentThreadId: null,
          actor: { type: "agent" },
          isSubagentChild: false,
          type: "thread.needs_input",
          requestId: REQ,
          kind: "approval"
        })
      ],
      stayOpen: true
    }]
    server.tools.t3_project_list = () => ({ structured: projectList })
    server.tools.t3_thread_list = () => ({
      structured: { threads: [threadListItem({ status: "waiting", settled: false, waitingForInput: true })] }
    })
    server.tools.t3_pending_request = () => ({ structured: { requestIds: [] } })
    // A newer approval waits too; only the announced request is described.
    server.tools.t3_thread_read = () => ({ structured: threadRead({ status: "waiting" }, approvalActivity(["other-req", REQ])) })
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const announced: Array<T3MilestoneEvent> = []
      yield* t3.milestones.pipe(Stream.runForEach((m) => Effect.sync(() => void announced.push(m))), Effect.forkChild)
      for (let i = 0; i < 20 && server.streamRequests.length < 3; i++) {
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 5)))
      }
      yield* Effect.promise(() => new Promise((r) => setTimeout(r, 20)))
      const needs = server.streamRequests.find((r) => r.name === "thread.needs_input")
      expect(needs?.params).toMatchObject({ cursor: "swa-bootstrap.0", maxAgeMs: 43_200_000, heartbeatMs: 15_000 })
      expect(server.streamRequests.find((r) => r.name === "thread.input_resolved")?.params.cursor).toBe("swa-bootstrap.0")
      // Raised before this gateway started: published (so the hub can banner it), marked a replay.
      expect(announced).toEqual([{ _tag: "NeedsInput", threadId: THREAD, requestId: REQ, kind: "approval", replay: true }])

      const [thread] = yield* t3.listThreads()
      expect(thread?.status).toBe("waiting")
      expect(thread?.pending).toMatchObject({ requestId: REQ, kind: "approval", summary: "Wants to write a file in the .claude folder" })

      // The placeholder id is never swapped for a cached request the user may not have heard.
      const stale = yield* Effect.exit(
        t3.respondApproval({ threadId: AgentId.make(THREAD), requestId: UNKNOWN_REQUEST_ID, decision: "accept" })
      )
      expect(failureReason(stale)).toContain("stale_request")
      expect(server.wsFrames).toEqual([])

      // Approving with the id the milestone named goes over the WebSocket RPC.
      yield* t3.respondApproval({ threadId: AgentId.make(THREAD), requestId: REQ, decision: "accept" })
      expect(server.wsUrls[0]).toBe("ws://t3.test:3773/ws?orchestrationProtocol=2&wsTicket=ticket-1")
      expect(server.wsFrames).toHaveLength(1)
      expect(server.wsFrames[0]).toMatchObject({
        _tag: "Request",
        tag: "orchestration.dispatchCommand",
        payload: { type: "runtime-request.respond", threadId: THREAD, requestId: REQ, decision: "accept" },
        headers: []
      })
      expect(String((server.wsFrames[0]?.payload as { commandId: string }).commandId)).toMatch(/^[0-9a-f-]{36}$/)
    }).pipe(Effect.provide(liveLayer(server)))
  })

  it.effect("a failed approval RPC is reported", () => {
    const server = new FakeT3Server()
    server.wsExit = { _tag: "Failure", cause: { _tag: "Fail", error: { message: "request is no longer pending" } } }
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      const exit = yield* Effect.exit(
        t3.respondApproval({ threadId: AgentId.make(THREAD), requestId: "req-1", decision: "decline" })
      )
      expect(failureReason(exit)).toContain("no longer pending")
      expect(server.wsFrames[0]).toMatchObject({ payload: { decision: "decline", requestId: "req-1" } })
    }).pipe(Effect.provide(liveLayer(server)))
  })
})

describe("answerForQuestion", () => {
  const q = (options: ReadonlyArray<{ label: string; value?: string }>, extra: Record<string, unknown> = {}) => ({
    id: "q",
    question: "?",
    options,
    ...extra
  })
  it("picks the option the user named, preferring the longest label", () => {
    expect(answerForQuestion(q([{ label: "Compact" }, { label: "Weekly forecast" }]), "the weekly forecast please")).toBe(
      "Weekly forecast"
    )
    expect(answerForQuestion(q([{ label: "Weekly" }, { label: "Weekly forecast" }]), "weekly forecast")).toBe("Weekly forecast")
  })
  it("sends the option value when it has one, and free text otherwise", () => {
    expect(answerForQuestion(q([{ label: "Blue", value: "b" }]), "Blue.")).toBe("b")
    expect(answerForQuestion(q([{ label: "Red" }, { label: "Blue" }], { allowCustomAnswer: true }), "Something green")).toBe(
      "Something green"
    )
    expect(answerForQuestion(q([]), "Something green")).toBe("Something green")
  })
  it("never guesses: no match among fixed options is no answer", () => {
    expect(answerForQuestion(q([{ label: "Red" }, { label: "Blue" }]), "Something green")).toBeNull()
  })
  it("a negated option is not a match", () => {
    const colors = q([{ label: "Red" }, { label: "Blue" }])
    expect(answerForQuestion(colors, "not red")).toBeNull()
    expect(answerForQuestion(colors, "don't use red, use blue")).toBe("Blue")
    expect(answerForQuestion(colors, "anything but blue")).toBeNull()
    expect(answerForQuestion(colors, "red please")).toBe("Red")
    expect(answerForQuestion(colors, "red or blue")).toBeNull()
  })
  it("answers a multi-select with a list", () => {
    expect(answerForQuestion(q([{ label: "Red" }, { label: "Blue" }], { multiSelect: true }), "red and blue")).toEqual([
      "Red",
      "Blue"
    ])
  })
})

describe("DryRunT3ClientLayer", () => {
  const dry = DryRunT3ClientLayer.pipe(Layer.provideMerge(FakeT3ClientLayer("work")))

  it("uses the same titles as the Host router", () => {
    expect(DRY_RUN_HOST_THREAD_TITLE).toBe(HOST_THREAD_TITLE)
    expect(DRY_RUN_HOST_PROJECT_TITLE).toBe(HOST_PROJECT_TITLE)
  })

  it.effect("skips every action on real threads", () =>
    Effect.gen(function*() {
      const t3 = yield* T3Client
      const george = AgentId.make("thread-george")
      expect((yield* t3.sendMessage({ threadId: george, message: "hi", mode: "restart" })).runId).toBe("")
      yield* t3.interruptThread(AgentId.make("thread-michael"), "x")
      yield* t3.respondApproval({ threadId: george, requestId: "req-george-1", decision: "accept" })
      yield* t3.answerQuestion({ threadId: george, requestId: "req-george-1", answer: "x" })
      expect((yield* t3.getThread(george)).pending?.requestId).toBe("req-george-1")
      expect((yield* t3.getThread(AgentId.make("thread-michael"))).status).toBe("working")
      // An unreadable thread counts as real work.
      expect((yield* t3.sendMessage({ threadId: AgentId.make("nope"), message: "hi", mode: "restart" })).runId).toBe("")
    }).pipe(Effect.provide(dry)))

  it.effect("launches smoke threads only in a Scratch folder, approval-required; other launches are skipped", () =>
    Effect.gen(function*() {
      const t3 = yield* T3Client
      const smoke = yield* t3.launchThread({ projectId: "proj-work", title: "SWA smoke dry run", message: "hello" })
      const thread = yield* t3.getThread(smoke)
      expect(thread.projectId).toBe("proj-scratch")
      const sent = yield* t3.sendMessage({ threadId: smoke, message: "again", mode: "restart" })
      expect(sent.runId).not.toBe("")
      const real = yield* t3.launchThread({ projectId: "proj-work", title: "Real work", message: "hello" })
      expect(real.startsWith("dry-run-")).toBe(true)
      expect((yield* t3.listThreads()).some((t) => t.title === "Real work")).toBe(false)
    }).pipe(Effect.provide(dry)))

  it.effect("gives smoke launches the configured small model unless one is named", () => {
    const seen: Array<unknown> = []
    const recording = Layer.effect(
      T3Client,
      Effect.map(T3Client, (inner) => ({
        ...inner,
        launchThread: (args: Parameters<typeof inner.launchThread>[0]) => {
          seen.push(args.modelSelection)
          return inner.launchThread(args)
        }
      }))
    ).pipe(Layer.provide(FakeT3ClientLayer("work")))
    const small = { instanceId: "claudeAgent", model: "claude-haiku-5-5" }
    return Effect.gen(function*() {
      const t3 = yield* T3Client
      yield* t3.launchThread({ projectId: "proj-work", title: "SWA smoke m", message: "hi" })
      yield* t3.launchThread({ projectId: "proj-work", title: "SWA smoke n", message: "hi", modelSelection: { instanceId: "a", model: "b" } })
      expect(seen).toEqual([small, { instanceId: "a", model: "b" }])
    }).pipe(Effect.provide(DryRunT3ClientLayerWith({ smokeModel: small }).pipe(Layer.provide(recording))))
  })

  it.effect("allows the Host thread only by its exact title, and only the Host project", () =>
    Effect.gen(function*() {
      const t3 = yield* T3Client
      const hostProject = yield* t3.createProject({
        title: HOST_PROJECT_TITLE,
        workspaceRoot: "/h",
        defaultModelSelection: { instanceId: "a", model: "b" }
      })
      expect(hostProject).toBe("proj-speakwithagents-host")
      const host = yield* t3.launchThread({ projectId: hostProject, title: HOST_THREAD_TITLE, message: "hi" })
      expect(host.startsWith("dry-run-")).toBe(false)
      expect((yield* t3.sendMessage({ threadId: host, message: "x", mode: "restart" })).runId).not.toBe("")
      // The Host title in a real project (a voice-started thread, or a crafted title) is skipped.
      const inRealProject = yield* t3.launchThread({ projectId: "proj-work", title: HOST_THREAD_TITLE, message: "hi" })
      expect(inRealProject.startsWith("dry-run-")).toBe(true)
      expect((yield* t3.sendMessage({ threadId: inRealProject, message: "x", mode: "restart" })).runId).toBe("")
      const lookalike = yield* t3.launchThread({ projectId: hostProject, title: `${HOST_THREAD_TITLE} copy`, message: "hi" })
      expect(lookalike.startsWith("dry-run-")).toBe(true)
      const other = yield* Effect.exit(
        t3.createProject({ title: "Other", workspaceRoot: "/o", defaultModelSelection: { instanceId: "a", model: "b" } })
      )
      expect(Exit.isFailure(other)).toBe(true)
    }).pipe(Effect.provide(dry)))
})
