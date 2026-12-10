import { existsSync, readFileSync } from "node:fs"
import {
  AgentId,
  type AgentStatus,
  GatewayUnavailable,
  PendingQuestion
} from "@swa/protocol"
import { Context, Effect, Layer, PubSub, Ref, Stream } from "effect"

export interface T3ProjectSummary {
  readonly projectId: string
  readonly name: string
  readonly path: string
}

export interface T3ThreadSummary {
  readonly threadId: AgentId
  readonly projectId: string
  readonly projectName: string
  readonly title: string
  readonly status: AgentStatus
  readonly pending: PendingQuestion | null
  readonly updatedAtMs: number
}

export interface T3MessageItem {
  readonly id: string
  readonly role: "user" | "assistant" | "system"
  readonly text: string
  readonly createdAtMs: number
}

export type T3MilestoneEvent =
  | {
      readonly _tag: "RunSettled"
      readonly threadId: AgentId
      readonly runId: string
      readonly latestText: string
    }
  | {
      readonly _tag: "NeedsInput"
      readonly threadId: AgentId
      readonly pending: PendingQuestion
    }
  | {
      readonly _tag: "InputResolved"
      readonly threadId: AgentId
      readonly requestId: string
    }

export class T3Client extends Context.Service<T3Client, {
  readonly listProjects: () => Effect.Effect<ReadonlyArray<T3ProjectSummary>, GatewayUnavailable>
  readonly listThreads: () => Effect.Effect<ReadonlyArray<T3ThreadSummary>, GatewayUnavailable>
  readonly readThreadMessages: (
    threadId: AgentId,
    limit?: number
  ) => Effect.Effect<ReadonlyArray<T3MessageItem>, GatewayUnavailable>
  readonly launchThread: (args: {
    readonly projectId: string
    readonly title: string
    readonly message: string
    readonly model?: string
  }) => Effect.Effect<AgentId, GatewayUnavailable>
  readonly sendMessage: (args: {
    readonly threadId: AgentId
    readonly message: string
    readonly mode: "restart" | "queue"
  }) => Effect.Effect<{ readonly runId: string; readonly latestReply?: string }, GatewayUnavailable>
  readonly interruptThread: (
    threadId: AgentId,
    reason: string
  ) => Effect.Effect<void, GatewayUnavailable>
  readonly answerQuestion: (args: {
    readonly threadId: AgentId
    readonly requestId: string
    readonly answer: string
  }) => Effect.Effect<void, GatewayUnavailable>
  readonly respondApproval: (args: {
    readonly threadId: AgentId
    readonly requestId: string
    readonly decision: "accept" | "decline"
  }) => Effect.Effect<void, GatewayUnavailable>
  readonly milestones: Stream.Stream<T3MilestoneEvent, GatewayUnavailable>
}>()("swa/T3Client") {}

const STATELESS_MCP_VERSION = "2026-07-28"
const LEGACY_MCP_VERSION = "2025-06-18"

async function* readSseOrJson(res: Response): AsyncGenerator<any> {
  const ct = res.headers.get("content-type") ?? ""
  if (!ct.includes("text/event-stream")) {
    const body = await res.text()
    if (body.trim()) yield JSON.parse(body)
    return
  }
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ""
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buf += value
    let idx: number
    while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = buf.slice(0, idx)
      buf = buf.slice(idx).replace(/^\r?\n\r?\n/, "")
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n")
      if (data) yield JSON.parse(data)
    }
  }
}

const mapT3Status = (raw: string | undefined, hasPending: boolean): AgentStatus => {
  if (hasPending) return "waiting"
  switch (raw) {
    case "running":
    case "working":
    case "queued":
      return "working"
    case "error":
    case "failed":
      return "error"
    case "waiting":
    case "completed":
    case "settled":
      return "done"
    default:
      return "idle"
  }
}

export interface LiveT3Options {
  readonly origin: string
  readonly mcpTokenFile: string
  readonly wsBearerFile: string
}

/**
 * Live T3 Code client using verified MCP Streamable HTTP (tools + SEP-3415 events/stream)
 * plus T3 WebSocket RPC (`/ws`) for permission approvals (`runtime-request.respond`).
 */
export const LiveT3ClientLayer = (options: LiveT3Options): Layer.Layer<T3Client, GatewayUnavailable> =>
  Layer.effect(
    T3Client,
    Effect.gen(function*() {
      if (!existsSync(options.mcpTokenFile)) {
        return yield* Effect.fail(
          new GatewayUnavailable({
            reason: `T3 MCP token file not found at ${options.mcpTokenFile}. Run with --demo or configure T3_MCP_TOKEN_FILE.`
          })
        )
      }
      const mcpToken = readFileSync(options.mcpTokenFile, "utf8").trim()
      const wsBearer = existsSync(options.wsBearerFile)
        ? readFileSync(options.wsBearerFile, "utf8").trim()
        : mcpToken

      const endpoint = new URL("/mcp", options.origin).href
      let sessionId: string | null = null
      let nextId = 1

      const headers = (extra: Record<string, string> = {}) => ({
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${mcpToken}`,
        ...extra
      })

      const ensureConnected = async () => {
        if (sessionId) return
        const res = await fetch(endpoint, {
          method: "POST",
          headers: headers(),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: nextId++,
            method: "initialize",
            params: {
              protocolVersion: LEGACY_MCP_VERSION,
              capabilities: {},
              clientInfo: { name: "speakwithagents-gateway", version: "0.1.0" }
            }
          })
        })
        if (!res.ok) throw new Error(`T3 MCP initialize HTTP ${res.status}`)
        sessionId = res.headers.get("mcp-session-id")
        for await (const _ of readSseOrJson(res)) {
          // drain initialize body
        }
        await fetch(endpoint, {
          method: "POST",
          headers: headers(
            sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": LEGACY_MCP_VERSION } : {}
          ),
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
        }).then((r) => r.body?.cancel())
      }

      const callTool = async <T = any>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
        await ensureConnected()
        const id = nextId++
        const res = await fetch(endpoint, {
          method: "POST",
          headers: headers(
            sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": LEGACY_MCP_VERSION } : {}
          ),
          body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })
        })
        if (!res.ok) throw new Error(`T3 tool ${name} HTTP ${res.status}`)
        for await (const msg of readSseOrJson(res)) {
          if (msg.id === id) {
            if (msg.error) throw new Error(`${name}: ${JSON.stringify(msg.error)}`)
            if (msg.result?.isError) {
              throw new Error(`${name} error: ${JSON.stringify(msg.result.structuredContent ?? msg.result.content)}`)
            }
            return (msg.result?.structuredContent ?? msg.result?.content) as T
          }
        }
        throw new Error(`${name}: empty MCP response`)
      }

      const dispatchWsApproval = async (threadId: string, requestId: string, decision: "accept" | "decline") => {
        const ticketRes = await fetch(new URL("/api/auth/websocket-ticket/rpc", options.origin), {
          method: "POST",
          headers: { authorization: `Bearer ${wsBearer}` }
        })
        if (!ticketRes.ok) throw new Error(`T3 WS ticket HTTP ${ticketRes.status}`)
        const { ticket } = (await ticketRes.json()) as { ticket: string }
        const wsUrl = new URL("/ws", options.origin.replace(/^http/, "ws"))
        wsUrl.searchParams.set("orchestrationProtocol", "2")
        wsUrl.searchParams.set("wsTicket", ticket)

        await new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(wsUrl.href)
          const reqId = "1"
          ws.onopen = () => {
            ws.send(
              JSON.stringify({
                _tag: "Request",
                id: reqId,
                tag: "orchestration.dispatchCommand",
                payload: {
                  type: "runtime-request.respond",
                  commandId: crypto.randomUUID(),
                  threadId,
                  requestId,
                  decision
                },
                headers: []
              })
            )
          }
          ws.onmessage = (ev) => {
            const parsed = JSON.parse(String(ev.data))
            const list = Array.isArray(parsed) ? parsed : [parsed]
            for (const m of list) {
              if (m._tag === "Exit" && String(m.requestId) === reqId) {
                ws.close()
                if (m.exit?._tag === "Success") resolve()
                else reject(new Error(`Approval failed: ${JSON.stringify(m.exit)}`))
              }
            }
          }
          ws.onerror = (err) => reject(new Error(String(err)))
        })
      }

      const wrap = <A>(fn: () => Promise<A>) =>
        Effect.tryPromise({
          try: fn,
          catch: (e) => new GatewayUnavailable({ reason: String(e) })
        })

      const milestonePubSub = yield* PubSub.unbounded<T3MilestoneEvent>()
      const pendingByThread = new Map<string, PendingQuestion>()

      // Background SEP-3415 event streams for live thread notifications
      const abort = new AbortController()
      yield* Effect.addFinalizer(() => Effect.sync(() => abort.abort()))

      const startEventStream = (eventName: string) =>
        Effect.forkScoped(
          Effect.tryPromise({
            try: async () => {
              const res = await fetch(endpoint, {
                method: "POST",
                signal: abort.signal,
                headers: headers({
                  "mcp-protocol-version": STATELESS_MCP_VERSION,
                  "mcp-method": "events/stream",
                  "mcp-name": eventName
                }),
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: nextId++,
                  method: "events/stream",
                  params: {
                    name: eventName,
                    arguments: {},
                    cursor: null,
                    heartbeatMs: 15_000,
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": STATELESS_MCP_VERSION,
                      "io.modelcontextprotocol/clientInfo": {
                        name: "speakwithagents-gateway",
                        version: "0.1.0"
                      },
                      "io.modelcontextprotocol/clientCapabilities": {}
                    }
                  }
                })
              })
              if (!res.ok) return
              for await (const msg of readSseOrJson(res)) {
                if (msg.method !== "notifications/events/event") continue
                const d = msg.params?.data
                if (!d?.threadId) continue
                const tid = AgentId.make(String(d.threadId))
                if (eventName === "thread.needs_input") {
                  const pending = new PendingQuestion({
                    requestId: String(d.requestId ?? crypto.randomUUID()),
                    kind: d.kind === "approval" ? "approval" : "user_input",
                    summary: String(d.summary ?? d.prompt ?? "Needs your input"),
                    options: Array.isArray(d.options) ? d.options.map(String) : []
                  })
                  pendingByThread.set(tid, pending)
                  PubSub.publishUnsafe(milestonePubSub, {
                    _tag: "NeedsInput",
                    threadId: tid,
                    pending
                  })
                } else if (eventName === "thread.input_resolved") {
                  pendingByThread.delete(tid)
                  PubSub.publishUnsafe(milestonePubSub, {
                    _tag: "InputResolved",
                    threadId: tid,
                    requestId: String(d.requestId ?? "")
                  })
                } else if (eventName === "thread.run_settled") {
                  PubSub.publishUnsafe(milestonePubSub, {
                    _tag: "RunSettled",
                    threadId: tid,
                    runId: String(d.runId ?? ""),
                    latestText: String(d.summary ?? "")
                  })
                }
              }
            },
            catch: () => undefined
          }).pipe(Effect.ignore)
        )

      yield* startEventStream("thread.run_settled")
      yield* startEventStream("thread.needs_input")
      yield* startEventStream("thread.input_resolved")

      return {
        listProjects: () =>
          wrap(async () => {
            const out = await callTool<{ projects?: Array<any> }>("t3_project_list", { limit: 100 })
            return (out.projects ?? []).map((p) => ({
              projectId: String(p.id ?? p.projectId),
              name: String(p.title ?? p.name ?? "Project"),
              path: String(p.workspaceRoot ?? p.path ?? "")
            }))
          }),

        listThreads: () =>
          wrap(async () => {
            const projects = await callTool<{ projects?: Array<any> }>("t3_project_list", { limit: 100 })
            const projMap = new Map<string, string>()
            for (const p of projects.projects ?? []) {
              projMap.set(String(p.id ?? p.projectId), String(p.title ?? p.name ?? "Project"))
            }
            const out = await callTool<{ threads?: Array<any> }>("t3_thread_list", {
              allProjects: true,
              limit: 25
            })
            const results: Array<T3ThreadSummary> = []
            for (const t of out.threads ?? []) {
              const tid = AgentId.make(String(t.threadId ?? t.id))
              const waitingFlag = Boolean(t.waitingForInput)
              let pending: PendingQuestion | null = pendingByThread.get(tid) ?? null
              if (waitingFlag && !pending) {
                try {
                  const list = await callTool<{ requestIds?: Array<string> }>("t3_pending_request", {
                    action: "list",
                    threadId: tid
                  })
                  const reqId = list.requestIds?.[0]
                  if (reqId) {
                    const q = await callTool<{
                      requestId?: string
                      questions?: Array<{
                        question?: string
                        header?: string
                        options?: Array<{ label?: string } | string>
                      }>
                    }>("t3_pending_request", {
                      action: "read",
                      threadId: tid,
                      requestId: reqId
                    })
                    const firstQ = q.questions?.[0]
                    pending = new PendingQuestion({
                      requestId: String(q.requestId ?? reqId),
                      kind: "user_input",
                      summary: String(firstQ?.question ?? firstQ?.header ?? "Waiting for your input"),
                      options: Array.isArray(firstQ?.options)
                        ? firstQ.options.map((o) => (typeof o === "string" ? o : String(o?.label ?? "")))
                        : []
                    })
                  } else {
                    pending = new PendingQuestion({
                      requestId: "pending",
                      kind: "approval",
                      summary: "Waiting for your input",
                      options: []
                    })
                  }
                } catch {
                  pending = new PendingQuestion({
                    requestId: "pending",
                    kind: "approval",
                    summary: "Waiting for your input",
                    options: []
                  })
                }
                pendingByThread.set(tid, pending)
              } else if (!waitingFlag) {
                pendingByThread.delete(tid)
                pending = null
              }

              const pid = String(t.projectId ?? "")
              const updatedAtMs =
                typeof t.updatedAt === "string"
                  ? Date.parse(t.updatedAt) || Date.now()
                  : Number(t.updatedAtMs ?? Date.now())

              results.push({
                threadId: tid,
                projectId: pid,
                projectName: projMap.get(pid) ?? "T3",
                title: String(t.title ?? "Untitled thread"),
                status: mapT3Status(t.status, pending !== null),
                pending,
                updatedAtMs
              })
            }
            return results
          }),

        readThreadMessages: (threadId, limit = 12) =>
          wrap(async () => {
            const out = await callTool<{ items?: Array<any> }>("t3_thread_read", {
              threadId,
              view: "messages",
              limit
            })
            return (out.items ?? []).map((item, idx) => ({
              id: String(item.itemId ?? item.id ?? `msg-${idx}`),
              role: item.type === "user_message" ? "user" : "assistant",
              text: String(item.text ?? ""),
              createdAtMs:
                typeof item.updatedAt === "string"
                  ? Date.parse(item.updatedAt) || Date.now()
                  : Number(item.createdAtMs ?? Date.now())
            }))
          }),

        launchThread: ({ projectId, title, message, model }) =>
          wrap(async () => {
            const out = await callTool<{ threadId: string }>("t3_thread_launch", {
              projectId,
              title,
              ...(model ? { modelSelection: { instanceId: "claudeAgent", model } } : {}),
              interactionMode: "default",
              message,
              clientRequestId: `swa-${crypto.randomUUID()}`
            })
            return AgentId.make(out.threadId)
          }),

        sendMessage: ({ threadId, message, mode }) =>
          wrap(async () => {
            const out = await callTool<{ runId?: string }>("t3_thread_send", {
              threadId,
              message,
              mode
            })
            return { runId: String(out.runId ?? crypto.randomUUID()) }
          }),

        interruptThread: (threadId, reason) =>
          wrap(async () => {
            await callTool("t3_thread_interrupt", { threadId, reason })
          }),

        answerQuestion: ({ threadId, requestId, answer }) =>
          wrap(async () => {
            const read = await callTool<{ questions?: Array<{ id: string }> }>("t3_pending_request", {
              action: "read",
              threadId,
              requestId
            })
            const answers = Object.fromEntries(
              (read.questions ?? [{ id: "q1" }]).map((q) => [q.id, answer])
            )
            await callTool("t3_pending_request", {
              action: "respond",
              threadId,
              requestId,
              answers
            })
          }),

        respondApproval: ({ threadId, requestId, decision }) =>
          wrap(() => dispatchWsApproval(threadId, requestId, decision)),

        milestones: Stream.fromPubSub(milestonePubSub)
      }
    })
  )

/**
 * Rich in-memory T3 Code simulator for unit/integration tests and `--demo` runs.
 * Mirrors the exact 6-agent Nocturne roster (Heart, Bella, Puck, Michael, Emma, George).
 */
export const FakeT3ClientLayer = (
  environment: "personal" | "work" = "personal"
): Layer.Layer<T3Client> =>
  Layer.effect(
    T3Client,
    Effect.gen(function*() {
      const seedThreads: Array<T3ThreadSummary> =
        environment === "personal"
          ? [
              {
                threadId: AgentId.make("thread-heart"),
                projectId: "proj-personal",
                projectName: "Personal",
                title: "Blog image pipeline",
                status: "done",
                pending: null,
                updatedAtMs: Date.now() - 120_000
              },
              {
                threadId: AgentId.make("thread-bella"),
                projectId: "proj-personal",
                projectName: "Personal",
                title: "Recipe app onboarding",
                status: "working",
                pending: null,
                updatedAtMs: Date.now() - 60_000
              },
              {
                threadId: AgentId.make("thread-puck"),
                projectId: "proj-personal",
                projectName: "Personal",
                title: "Home dashboard tiles",
                status: "waiting",
                pending: new PendingQuestion({
                  requestId: "req-puck-1",
                  kind: "user_input",
                  summary: "Keep compact weather tile or expand weekly forecast?",
                  options: ["Compact", "Weekly forecast"]
                }),
                updatedAtMs: Date.now() - 15_000
              }
            ]
          : [
              {
                threadId: AgentId.make("thread-michael"),
                projectId: "proj-work",
                projectName: "Work",
                title: "Billing webhook fix",
                status: "working",
                pending: null,
                updatedAtMs: Date.now() - 90_000
              },
              {
                threadId: AgentId.make("thread-emma"),
                projectId: "proj-work",
                projectName: "Work",
                title: "SSO login redirect",
                status: "error",
                pending: null,
                updatedAtMs: Date.now() - 45_000
              },
              {
                threadId: AgentId.make("thread-george"),
                projectId: "proj-work",
                projectName: "Work",
                title: "Auth refactor",
                status: "waiting",
                pending: new PendingQuestion({
                  requestId: "req-george-1",
                  kind: "approval",
                  summary: "Run session token migration on staging?",
                  options: ["Approve", "Decline"]
                }),
                updatedAtMs: Date.now() - 10_000
              }
            ]

      const threadsRef = yield* Ref.make<Array<T3ThreadSummary>>(seedThreads)
      const messagesRef = yield* Ref.make<Map<string, Array<T3MessageItem>>>(
        new Map([
          [
            "thread-george",
            [
              {
                id: "m-g-1",
                role: "assistant",
                text: [
                  "The auth refactor is done. All forty-two tests pass, though I changed the session token format — want to review the migration before I merge?",
                  "",
                  "```diff",
                  "@@ -18,7 +18,9 @@ export function issueSession(user)",
                  '-  const token = randomBytes(32).toString("hex");',
                  "+  const token = signToken({ sub: user.id, iat: Date.now() });",
                  "```",
                  "",
                  "The token is now a signed payload instead of random hex. Existing sessions are rewritten lazily on first use so nobody gets logged out. The migration hasn't run on staging yet.",
                  "Modified: src/auth/session.ts, src/auth/token.ts, migrations/20261210_session_token.sql"
                ].join("\n"),
                createdAtMs: Date.now() - 20_000
              }
            ]
          ],
          [
            "thread-heart",
            [
              {
                id: "m-h-1",
                role: "assistant",
                text: "The image pipeline is done. Thumbnails now generate in the background, and uploads are twice as fast. All nineteen pipeline tests are green and the worker queue drains cleanly under load.",
                createdAtMs: Date.now() - 120_000
              }
            ]
          ],
          [
            "thread-puck",
            [
              {
                id: "m-p-1",
                role: "assistant",
                text: "Quick decision on the home dashboard tiles: should I keep the compact weather tile or expand it to a seven-day forecast?",
                createdAtMs: Date.now() - 15_000
              }
            ]
          ]
        ])
      )
      const pubsub = yield* PubSub.unbounded<T3MilestoneEvent>()

      return {
        listProjects: () =>
          Effect.succeed([
            {
              projectId: environment === "personal" ? "proj-personal" : "proj-work",
              name: environment === "personal" ? "Personal" : "Work",
              path: "/workspace/demo"
            }
          ]),

        listThreads: () => Ref.get(threadsRef),

        readThreadMessages: (threadId, limit = 12) =>
          Ref.get(messagesRef).pipe(
            Effect.map((m) => (m.get(threadId) ?? []).slice(-limit))
          ),

        launchThread: ({ projectId, title, message }) =>
          Effect.gen(function*() {
            const id = AgentId.make(`thread-${crypto.randomUUID().slice(0, 8)}`)
            yield* Ref.update(threadsRef, (list) => [
              {
                threadId: id,
                projectId,
                projectName: environment === "personal" ? "Personal" : "Work",
                title,
                status: "working" as const,
                pending: null,
                updatedAtMs: Date.now()
              },
              ...list
            ])
            yield* Ref.update(messagesRef, (map) => {
              const next = new Map(map)
              next.set(id, [{ id: `u-${Date.now()}`, role: "user", text: message, createdAtMs: Date.now() }])
              return next
            })
            return id
          }),

        sendMessage: ({ threadId, message }) =>
          Effect.gen(function*() {
            const runId = `run-${crypto.randomUUID().slice(0, 8)}`
            const reply = `Got it — I'll handle "${message.slice(0, 80)}" right away and ping you when it settles.`
            yield* Ref.update(messagesRef, (map) => {
              const next = new Map(map)
              const prev = next.get(threadId) ?? []
              next.set(threadId, [
                ...prev,
                { id: `u-${Date.now()}`, role: "user", text: message, createdAtMs: Date.now() },
                { id: `a-${Date.now() + 1}`, role: "assistant", text: reply, createdAtMs: Date.now() + 1 }
              ])
              return next
            })
            yield* Ref.update(threadsRef, (list) =>
              list.map((t) =>
                t.threadId === threadId ? { ...t, status: "done" as const, updatedAtMs: Date.now() } : t
              )
            )
            yield* PubSub.publish(pubsub, { _tag: "RunSettled", threadId, runId, latestText: reply })
            return { runId, latestReply: reply }
          }),

        interruptThread: (threadId) =>
          Ref.update(threadsRef, (list) =>
            list.map((t) =>
              t.threadId === threadId ? { ...t, status: "idle" as const, updatedAtMs: Date.now() } : t
            )
          ),

        answerQuestion: ({ threadId, requestId }) =>
          Effect.gen(function*() {
            yield* Ref.update(threadsRef, (list) =>
              list.map((t) =>
                t.threadId === threadId
                  ? { ...t, status: "working" as const, pending: null, updatedAtMs: Date.now() }
                  : t
              )
            )
            yield* PubSub.publish(pubsub, { _tag: "InputResolved", threadId, requestId })
          }),

        respondApproval: ({ threadId, requestId }) =>
          Effect.gen(function*() {
            yield* Ref.update(threadsRef, (list) =>
              list.map((t) =>
                t.threadId === threadId
                  ? { ...t, status: "working" as const, pending: null, updatedAtMs: Date.now() }
                  : t
              )
            )
            yield* PubSub.publish(pubsub, { _tag: "InputResolved", threadId, requestId })
          }),

        milestones: Stream.fromPubSub(pubsub)
      }
    })
  )
