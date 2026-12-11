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
  readonly settled: boolean
  readonly archived: boolean
  readonly parentThreadId: string | null
}

export interface T3MessageItem {
  readonly id: string
  readonly role: "user" | "assistant" | "system"
  readonly text: string
  readonly createdAtMs: number
  readonly runId: string | null
}

export interface T3ModelSelection {
  readonly instanceId: string
  readonly model: string
}

export type T3RuntimeMode = "approval-required" | "auto-accept-edits" | "auto" | "full-access"

export type T3MilestoneEvent =
  | {
    readonly _tag: "RunSettled"
    readonly threadId: AgentId
    readonly runId: string
    readonly outcome: string
  }
  | {
    readonly _tag: "NeedsInput"
    readonly threadId: AgentId
    readonly requestId: string
    readonly kind: "approval" | "user_input"
  }
  | {
    readonly _tag: "InputResolved"
    readonly threadId: AgentId
    readonly requestId: string
  }

export interface T3RunWaitResult {
  /** T3 run status (completed, failed, interrupted, running, ...). */
  readonly status: string
  readonly timedOut: boolean
}

export class T3Client extends Context.Service<T3Client, {
  readonly listProjects: () => Effect.Effect<ReadonlyArray<T3ProjectSummary>, GatewayUnavailable>
  readonly createProject: (args: {
    readonly title: string
    readonly workspaceRoot: string
    readonly defaultModelSelection: T3ModelSelection
  }) => Effect.Effect<string, GatewayUnavailable>
  /** Newest first. Includes settled, archived and child threads; callers filter. */
  readonly listThreads: (options?: {
    readonly projectId?: string
    readonly titleContains?: string
    readonly limit?: number
  }) => Effect.Effect<ReadonlyArray<T3ThreadSummary>, GatewayUnavailable>
  readonly getThread: (threadId: AgentId) => Effect.Effect<T3ThreadSummary, GatewayUnavailable>
  /** Oldest first (the newest `limit` messages). */
  readonly readThreadMessages: (
    threadId: AgentId,
    limit?: number
  ) => Effect.Effect<ReadonlyArray<T3MessageItem>, GatewayUnavailable>
  readonly launchThread: (args: {
    readonly projectId: string
    readonly title: string
    readonly message: string
    readonly modelSelection?: T3ModelSelection
    readonly runtimeMode?: T3RuntimeMode
  }) => Effect.Effect<AgentId, GatewayUnavailable>
  readonly sendMessage: (args: {
    readonly threadId: AgentId
    readonly message: string
    readonly mode: "restart" | "queue"
    readonly freshContext?: boolean
  }) => Effect.Effect<{ readonly runId: string }, GatewayUnavailable>
  /** Blocks until the run leaves the running states or `timeoutMs` passes. */
  readonly waitForRun: (args: {
    readonly threadId: AgentId
    readonly runId: string
    readonly timeoutMs: number
  }) => Effect.Effect<T3RunWaitResult, GatewayUnavailable>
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
const RUNNING_STATUSES = new Set(["preparing", "queued", "starting", "running"])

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

/** Maps a T3 thread status onto the app's five states. */
export const mapT3Status = (raw: string | undefined, hasPending: boolean): AgentStatus => {
  if (hasPending) return "waiting"
  switch (raw) {
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting": // T3 "waiting": blocked on a sub-thread or background task, still busy
      return "working"
    case "failed":
      return "error"
    case "completed":
      return "done"
    default: // idle, interrupted, cancelled, rolled_back
      return "idle"
  }
}

const parseTime = (raw: unknown): number =>
  typeof raw === "string" ? Date.parse(raw) || Date.now() : Number(raw ?? Date.now())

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
      let connecting: Promise<void> | null = null
      let nextId = 1

      const headers = (extra: Record<string, string> = {}) => ({
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${mcpToken}`,
        ...extra
      })

      const connect = async () => {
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
        const sid = res.headers.get("mcp-session-id")
        for await (const _ of readSseOrJson(res)) {
          // drain initialize body
        }
        await fetch(endpoint, {
          method: "POST",
          headers: headers(sid ? { "mcp-session-id": sid, "mcp-protocol-version": LEGACY_MCP_VERSION } : {}),
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
        }).then((r) => r.body?.cancel())
        sessionId = sid
      }

      const ensureConnected = async () => {
        if (sessionId) return
        connecting ??= connect().finally(() => {
          connecting = null
        })
        await connecting
      }

      const callToolOnce = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
        await ensureConnected()
        const id = nextId++
        const res = await fetch(endpoint, {
          method: "POST",
          headers: headers(
            sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": LEGACY_MCP_VERSION } : {}
          ),
          body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })
        })
        if (res.status === 404 || res.status === 400) {
          // Session expired (T3 restarted): reconnect once.
          await res.body?.cancel()
          sessionId = null
          throw new SessionLost()
        }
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

      const callTool = async <T = any>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
        try {
          return await callToolOnce<T>(name, args)
        } catch (e) {
          if (e instanceof SessionLost) return await callToolOnce<T>(name, args)
          throw e
        }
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

      const readQuestion = async (tid: string, reqId: string): Promise<PendingQuestion | null> => {
        const q = await callTool<{
          requestId?: string
          questions?: Array<{
            question?: string
            header?: string
            options?: Array<{ label?: string } | string>
          }>
        }>("t3_pending_request", { action: "read", threadId: tid, requestId: reqId })
        const firstQ = q.questions?.[0]
        if (!firstQ) return null
        return new PendingQuestion({
          requestId: String(q.requestId ?? reqId),
          kind: "user_input",
          summary: String(firstQ.question ?? firstQ.header ?? "Waiting for your input"),
          options: Array.isArray(firstQ.options)
            ? firstQ.options.map((o) => (typeof o === "string" ? o : String(o?.label ?? "")))
            : []
        })
      }

      /** Pending question for a thread T3 reports as waiting for input. */
      const resolvePending = async (tid: AgentId, waiting: boolean): Promise<PendingQuestion | null> => {
        if (!waiting) {
          pendingByThread.delete(tid)
          return null
        }
        const cached = pendingByThread.get(tid)
        if (cached && cached.summary !== PLACEHOLDER_SUMMARY) return cached
        let pending: PendingQuestion | null = null
        try {
          if (cached?.kind === "user_input") {
            pending = await readQuestion(tid, cached.requestId)
          } else if (!cached) {
            const list = await callTool<{ requestIds?: Array<string> }>("t3_pending_request", {
              action: "list",
              threadId: tid
            })
            const reqId = list.requestIds?.[0]
            if (reqId) pending = await readQuestion(tid, reqId)
          }
        } catch {
          // fall through to the placeholder
        }
        pending ??= cached ?? new PendingQuestion({
          requestId: "pending",
          kind: "approval",
          summary: PLACEHOLDER_SUMMARY,
          options: []
        })
        pendingByThread.set(tid, pending)
        return pending
      }

      const projectNames = async (): Promise<Map<string, string>> => {
        const projects = await callTool<{ projects?: Array<any> }>("t3_project_list", { limit: 100 })
        const map = new Map<string, string>()
        for (const p of projects.projects ?? []) {
          map.set(String(p.id ?? p.projectId), String(p.title ?? p.name ?? "Project"))
        }
        return map
      }

      const toSummary = async (
        t: any,
        projMap: Map<string, string>,
        waiting: boolean
      ): Promise<T3ThreadSummary> => {
        const tid = AgentId.make(String(t.threadId ?? t.id))
        const pending = await resolvePending(tid, waiting)
        const pid = String(t.projectId ?? "")
        return {
          threadId: tid,
          projectId: pid,
          projectName: projMap.get(pid) ?? "T3",
          title: String(t.title ?? "Untitled thread"),
          status: mapT3Status(t.status, pending !== null),
          pending,
          updatedAtMs: parseTime(t.updatedAt ?? t.updatedAtMs),
          settled: Boolean(t.settled),
          archived: Boolean(t.archived),
          parentThreadId: t.parentThreadId ? String(t.parentThreadId) : null
        }
      }

      // Background SEP-3415 event streams for live thread notifications. Each one reconnects
      // (resuming from its last cursor) when T3 closes it or restarts.
      const abort = new AbortController()
      yield* Effect.addFinalizer(() => Effect.sync(() => abort.abort()))

      const runEventStream = (eventName: string, cursorRef: { current: string | null }) =>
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
                  cursor: cursorRef.current,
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
            if (!res.ok) {
              await res.body?.cancel()
              cursorRef.current = null
              throw new Error(`events/stream ${eventName} HTTP ${res.status}`)
            }
            for await (const msg of readSseOrJson(res)) {
              const cursor = msg.params?.cursor ?? msg.cursor
              if (typeof cursor === "string") cursorRef.current = cursor
              if (msg.error) {
                cursorRef.current = null
                throw new Error(`events/stream ${eventName}: ${JSON.stringify(msg.error)}`)
              }
              if (msg.method !== "notifications/events/event") continue
              const d = msg.params?.data
              if (!d?.threadId) continue
              const tid = AgentId.make(String(d.threadId))
              if (eventName === "thread.needs_input") {
                const kind = d.kind === "approval" ? "approval" : "user_input"
                const requestId = String(d.requestId ?? "")
                pendingByThread.set(
                  tid,
                  new PendingQuestion({ requestId, kind, summary: PLACEHOLDER_SUMMARY, options: [] })
                )
                PubSub.publishUnsafe(milestonePubSub, { _tag: "NeedsInput", threadId: tid, requestId, kind })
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
                  outcome: String(d.outcome ?? "completed")
                })
              }
            }
          },
          catch: (e) => new GatewayUnavailable({ reason: String(e) })
        }).pipe(
          Effect.tapError((e) => Effect.logDebug(`[t3] ${eventName} stream dropped: ${e.reason}`)),
          Effect.ignore,
          Effect.andThen(Effect.sleep("2 seconds")),
          Effect.forever,
          Effect.forkScoped
        )

      for (const name of ["thread.run_settled", "thread.needs_input", "thread.input_resolved"]) {
        yield* runEventStream(name, { current: null })
      }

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

        createProject: ({ title, workspaceRoot, defaultModelSelection }) =>
          wrap(async () => {
            const out = await callTool<{ id?: string; projectId?: string }>("t3_project_create", {
              title,
              workspaceRoot,
              createWorkspaceRootIfMissing: true
            })
            const projectId = String(out.id ?? out.projectId)
            // T3 only takes a default model on update, not on create.
            await callTool("t3_project_update", { projectId, defaultModelSelection })
            return projectId
          }),

        listThreads: (opts = {}) =>
          wrap(async () => {
            const projMap = await projectNames()
            const out = await callTool<{ threads?: Array<any> }>("t3_thread_list", {
              ...(opts.projectId ? { projectId: opts.projectId } : { allProjects: true }),
              ...(opts.titleContains ? { titleContains: opts.titleContains } : {}),
              limit: opts.limit ?? 100
            })
            return Promise.all(
              (out.threads ?? []).map((t) => toSummary(t, projMap, Boolean(t.waitingForInput)))
            )
          }),

        getThread: (threadId) =>
          wrap(async () => {
            const projMap = await projectNames()
            const out = await callTool<{ thread: any }>("t3_thread_read", { threadId, limit: 1 })
            return toSummary(out.thread, projMap, Number(out.thread?.pendingRequestCount ?? 0) > 0)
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
              role: item.type === "user_message" ? "user" as const : "assistant" as const,
              text: String(item.text ?? ""),
              createdAtMs: parseTime(item.updatedAt ?? item.createdAtMs),
              runId: item.runId ? String(item.runId) : null
            }))
          }),

        launchThread: ({ projectId, title, message, modelSelection, runtimeMode }) =>
          wrap(async () => {
            const out = await callTool<{ threadId: string }>("t3_thread_launch", {
              projectId,
              title,
              ...(modelSelection ? { modelSelection } : {}),
              ...(runtimeMode ? { runtimeMode } : {}),
              interactionMode: "default",
              message,
              clientRequestId: `swa-${crypto.randomUUID()}`
            })
            return AgentId.make(out.threadId)
          }),

        sendMessage: ({ threadId, message, mode, freshContext }) =>
          wrap(async () => {
            const send = (m: string) =>
              callTool<{ runId?: string }>("t3_thread_send", {
                threadId,
                message,
                mode: m,
                ...(freshContext ? { freshContext: true } : {}),
                clientRequestId: `swa-${crypto.randomUUID()}`
              })
            let out: { runId?: string }
            try {
              out = await send(mode)
            } catch (e) {
              // T3 refuses "restart" when nothing is running; then just start a new turn.
              if (mode !== "restart" || !/thread_not_sendable|no running turn/.test(String(e))) throw e
              out = await send("auto")
            }
            return { runId: String(out.runId ?? "") }
          }),

        waitForRun: ({ threadId, runId, timeoutMs }) =>
          wrap(async () => {
            const deadline = Date.now() + timeoutMs
            while (true) {
              const remaining = deadline - Date.now()
              if (remaining <= 0) return { status: "running", timedOut: true }
              const out = await callTool<{ status?: string; timedOut?: boolean }>("t3_thread_wait", {
                threadId,
                ...(runId ? { runId } : {}),
                timeoutMs: Math.max(1_000, Math.min(remaining, 45_000))
              })
              const status = String(out.status ?? "completed")
              if (!out.timedOut && !RUNNING_STATUSES.has(status)) return { status, timedOut: false }
            }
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

class SessionLost extends Error {}

const PLACEHOLDER_SUMMARY = "Waiting for your input"

/** The kinds of agent thread a dry run may still act on: throwaway smoke threads and the Host. */
export const DRY_RUN_ALLOWED_TITLE_PREFIXES = ["SWA smoke", "[SpeakWithAgents Host]"] as const

/**
 * Wraps a T3Client so it only acts on smoke-test threads and the Host thread. Every other
 * send / interrupt / answer / approval / launch is logged and skipped. Turn on with
 * `SWA_DRY_RUN_ACTIONS=1` to exercise Host routing against real threads safely.
 */
export const DryRunT3ClientLayer = Layer.effect(
  T3Client,
  Effect.gen(function*() {
    const inner = yield* T3Client
    const allowedTitle = (title: string) => DRY_RUN_ALLOWED_TITLE_PREFIXES.some((p) => title.startsWith(p))
    const allowed = (threadId: AgentId) =>
      inner.getThread(threadId).pipe(
        Effect.map((t) => ({ ok: allowedTitle(t.title), title: t.title })),
        Effect.orElseSucceed(() => ({ ok: false, title: "(unknown)" }))
      )
    const guard = <A>(
      threadId: AgentId,
      action: string,
      run: Effect.Effect<A, GatewayUnavailable>,
      skipped: A
    ): Effect.Effect<A, GatewayUnavailable> =>
      Effect.flatMap(allowed(threadId), ({ ok, title }) =>
        ok
          ? run
          : Effect.logWarning(`[dry-run] would ${action} on thread ${threadId} ("${title}"); skipped`).pipe(
            Effect.as(skipped)
          ))

    return {
      ...inner,
      launchThread: (args) =>
        allowedTitle(args.title)
          ? inner.launchThread(args)
          : Effect.logWarning(`[dry-run] would launch thread "${args.title}"; skipped`).pipe(
            Effect.as(AgentId.make(`dry-run-${crypto.randomUUID().slice(0, 8)}`))
          ),
      sendMessage: (args) =>
        guard(args.threadId, `send (${args.mode}) "${args.message.slice(0, 80)}"`, inner.sendMessage(args), {
          runId: ""
        }),
      interruptThread: (threadId, reason) =>
        guard(threadId, `interrupt (${reason})`, inner.interruptThread(threadId, reason), undefined),
      answerQuestion: (args) =>
        guard(args.threadId, `answer ${args.requestId} with "${args.answer.slice(0, 80)}"`, inner.answerQuestion(args), undefined),
      respondApproval: (args) =>
        guard(args.threadId, `${args.decision} approval ${args.requestId}`, inner.respondApproval(args), undefined)
    }
  })
)

const LIVE_FLAGS = { settled: false, archived: false, parentThreadId: null } as const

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
                updatedAtMs: Date.now() - 120_000,
                ...LIVE_FLAGS
              },
              {
                threadId: AgentId.make("thread-bella"),
                projectId: "proj-personal",
                projectName: "Personal",
                title: "Recipe app onboarding",
                status: "working",
                pending: null,
                updatedAtMs: Date.now() - 60_000,
                ...LIVE_FLAGS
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
                updatedAtMs: Date.now() - 15_000,
                ...LIVE_FLAGS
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
                updatedAtMs: Date.now() - 90_000,
                ...LIVE_FLAGS
              },
              {
                threadId: AgentId.make("thread-emma"),
                projectId: "proj-work",
                projectName: "Work",
                title: "SSO login redirect",
                status: "error",
                pending: null,
                updatedAtMs: Date.now() - 45_000,
                ...LIVE_FLAGS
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
                updatedAtMs: Date.now() - 10_000,
                ...LIVE_FLAGS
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
                createdAtMs: Date.now() - 20_000,
                runId: "run-g-1"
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
                createdAtMs: Date.now() - 120_000,
                runId: "run-h-1"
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
                createdAtMs: Date.now() - 15_000,
                runId: "run-p-1"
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

        createProject: ({ title }) => Effect.succeed(`proj-${title.toLowerCase().replace(/\W+/g, "-")}`),

        listThreads: () => Ref.get(threadsRef),

        getThread: (threadId) =>
          Ref.get(threadsRef).pipe(
            Effect.flatMap((list) => {
              const found = list.find((t) => t.threadId === threadId)
              return found
                ? Effect.succeed(found)
                : Effect.fail(new GatewayUnavailable({ reason: `Unknown thread ${threadId}` }))
            })
          ),

        waitForRun: () => Effect.succeed({ status: "completed", timedOut: false }),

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
                updatedAtMs: Date.now(),
                ...LIVE_FLAGS
              },
              ...list
            ])
            yield* Ref.update(messagesRef, (map) => {
              const next = new Map(map)
              next.set(id, [{ id: `u-${Date.now()}`, role: "user", text: message, createdAtMs: Date.now(), runId: null }])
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
                { id: `u-${Date.now()}`, role: "user", text: message, createdAtMs: Date.now(), runId },
                { id: `a-${Date.now() + 1}`, role: "assistant", text: reply, createdAtMs: Date.now() + 1, runId }
              ])
              return next
            })
            yield* Ref.update(threadsRef, (list) =>
              list.map((t) =>
                t.threadId === threadId ? { ...t, status: "done" as const, updatedAtMs: Date.now() } : t
              )
            )
            yield* PubSub.publish(pubsub, { _tag: "RunSettled", threadId, runId, outcome: "completed" })
            return { runId }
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
