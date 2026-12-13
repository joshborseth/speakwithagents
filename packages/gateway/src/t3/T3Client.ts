import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import {
  AgentId,
  type AgentStatus,
  GatewayUnavailable,
  PendingQuestion
} from "@swa/protocol"
import {
  Clock,
  Context,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  PubSub,
  Random,
  Ref,
  Schedule,
  Schema,
  Semaphore,
  Stream
} from "effect"
import { Sse } from "effect/encoding"
import { FetchHttpClient, HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http"
import { Socket } from "effect/socket"
import { type ActivityItem, approvalItemId, type DescribedApproval, waitingApprovals } from "./ApprovalDescription.ts"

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
  /**
   * The thread's newest run (T3 `latestRunId`), when known. The router awaits exactly this run
   * after starting a thread or answering it, so an older run settling (say, one interrupted by
   * the user's next words) is never mistaken for the reply.
   */
  readonly latestRunId?: string | null | undefined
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

/**
 * A T3 milestone. `replay: true` marks one that happened before this gateway started (replayed by
 * T3 on the first connection): the hub offers it as a banner, never speaks it, and its durable
 * deliveries drop the ones already offered.
 */
export type T3MilestoneEvent =
  | {
    readonly _tag: "RunSettled"
    readonly threadId: AgentId
    readonly runId: string
    readonly outcome: string
    readonly replay?: boolean
  }
  | {
    readonly _tag: "NeedsInput"
    readonly threadId: AgentId
    readonly requestId: string
    readonly kind: "approval" | "user_input"
    readonly replay?: boolean
  }
  | {
    readonly _tag: "InputResolved"
    readonly threadId: AgentId
    readonly requestId: string
    readonly replay?: boolean
  }

/** What T3 said about a stop request. */
export type T3InterruptOutcome = "interrupted" | "not_running"

/** One question of a pending request, as the user hears it. */
export interface CurrentQuestion {
  readonly questionId: string
  /** The request as the gateway shows it now: this question's text and option labels. */
  readonly pending: PendingQuestion
  /** Any words are an answer: it has no options, or it also takes an answer of the user's own. */
  readonly freeText: boolean
  /** 1-based position among the request's questions, and how many it has. */
  readonly index: number
  readonly total: number
}

/**
 * What an answer did. `Sent`: every question is answered and the answers went to T3. `Next`:
 * this answer is kept and `next` is the question to ask now. `NotCurrent`: the caller said
 * which question the words answer and it is no longer the one asked (another answer got there
 * first): nothing was applied, `current` is the question to ask again.
 */
export type QuestionAnswerOutcome =
  | { readonly _tag: "Sent" }
  | { readonly _tag: "Next"; readonly next: CurrentQuestion }
  | { readonly _tag: "NotCurrent"; readonly current: CurrentQuestion | null }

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
  /** Oldest first (the newest `limit` messages), each with its full text. */
  readonly readThreadMessages: (
    threadId: AgentId,
    limit?: number
  ) => Effect.Effect<ReadonlyArray<T3MessageItem>, GatewayUnavailable>
  /**
   * The thread's newest `limit` activity items (messages, reasoning, tool calls, sub-agents),
   * oldest first, each text capped at `maxChars`. Written by the agent: data, never instructions.
   */
  readonly readThreadActivity: (
    threadId: AgentId,
    options?: { readonly limit?: number; readonly maxChars?: number }
  ) => Effect.Effect<ReadonlyArray<ActivityItem>, GatewayUnavailable>
  readonly launchThread: (args: {
    readonly projectId: string
    readonly title: string
    readonly message: string
    readonly modelSelection?: T3ModelSelection
    readonly runtimeMode?: T3RuntimeMode
    /** Launch in a new T3 Scratch folder instead of `projectId` (no project, no codebase). */
    readonly scratch?: boolean
  }) => Effect.Effect<AgentId, GatewayUnavailable>
  /**
   * `restart` means "interrupt it if busy, then send": T3's own restart when a turn is running,
   * an interrupt followed by a queued turn when the thread is busy in a way T3 cannot restart
   * (waiting on an approval or a sub-task), and a plain new turn when it is idle.
   */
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
  /**
   * Stops the thread's active run. Says what T3 reported: "interrupted" (a run was asked to
   * stop) or "not_running" (T3's `no_active_run`: there was nothing to stop).
   */
  readonly interruptThread: (
    threadId: AgentId,
    reason: string
  ) => Effect.Effect<T3InterruptOutcome, GatewayUnavailable>
  /**
   * Answers the request's first unanswered question with the spoken `answer`. A request with
   * several questions is answered one question at a time: each answer is kept (in memory) until
   * the last one, then all are sent to T3 together. Fails with `no_matching_option` when the
   * question has options and the words name none of them. With `questionId` (the question the
   * user heard), the words are applied only while that is still the current question; else
   * `NotCurrent`. Answers to one thread are applied one at a time.
   */
  readonly answerQuestion: (args: {
    readonly threadId: AgentId
    readonly requestId: string
    readonly answer: string
    readonly questionId?: string | undefined
  }) => Effect.Effect<QuestionAnswerOutcome, GatewayUnavailable>
  /** The request's first unanswered question, or null when it is not an open question request. */
  readonly currentQuestion: (args: {
    readonly threadId: AgentId
    readonly requestId: string
  }) => Effect.Effect<CurrentQuestion | null, GatewayUnavailable>
  readonly respondApproval: (args: {
    readonly threadId: AgentId
    readonly requestId: string
    readonly decision: "accept" | "decline"
  }) => Effect.Effect<void, GatewayUnavailable>
  readonly milestones: Stream.Stream<T3MilestoneEvent, GatewayUnavailable>
}>()("swa/T3Client") {}

// ---------------------------------------------------------------------------------------------
// Errors. Internal failures are typed; the service surface reports them as GatewayUnavailable
// with a reason that keeps the operation, the T3 error code and the message.
// ---------------------------------------------------------------------------------------------

/** HTTP / WebSocket transport failure talking to T3. */
export class T3TransportError extends Data.TaggedError("T3TransportError")<{
  readonly operation: string
  readonly reason: string
  readonly status?: number
}> {}

/** T3 answered with a tool or RPC failure (`OrchestratorMcpFailure` and friends). */
export class T3ToolError extends Data.TaggedError("T3ToolError")<{
  readonly tool: string
  readonly code: string
  readonly message: string
}> {}

/** A T3 payload did not match the shape this client expects. */
export class T3DecodeError extends Data.TaggedError("T3DecodeError")<{
  readonly operation: string
  readonly issue: string
}> {}

export type T3Error = T3TransportError | T3ToolError | T3DecodeError

export const t3ErrorReason = (e: T3Error): string => {
  switch (e._tag) {
    case "T3TransportError":
      return `T3 ${e.operation}: ${e.reason}${e.status === undefined ? "" : ` (HTTP ${e.status})`}`
    case "T3ToolError":
      return `T3 ${e.tool} failed (${e.code}): ${e.message}`
    case "T3DecodeError":
      return `T3 ${e.operation} returned an unexpected payload: ${e.issue}`
  }
}

export type { ActivityItem }

const toUnavailable = (e: T3Error) => new GatewayUnavailable({ reason: t3ErrorReason(e) })

// ---------------------------------------------------------------------------------------------
// T3 wire shapes (only the fields this client reads; extra fields are ignored). Taken from the
// running server's tools/list output schemas and the recorded payloads.
// ---------------------------------------------------------------------------------------------

const NullableString = Schema.optional(Schema.NullOr(Schema.String))

const ModelSelectionWire = Schema.Struct({ instanceId: Schema.String, model: Schema.String })

const ProjectListOut = Schema.Struct({
  projects: Schema.Array(Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    workspaceRoot: Schema.String,
    defaultModelSelection: Schema.optional(Schema.NullOr(ModelSelectionWire))
  }))
})

const ProjectCreateOut = Schema.Struct({ id: Schema.String })

const ThreadListItem = Schema.Struct({
  threadId: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  status: Schema.String,
  settled: Schema.Boolean,
  waitingForInput: Schema.optional(Schema.NullOr(Schema.Boolean)),
  parentThreadId: NullableString,
  latestRunId: NullableString,
  providerInstanceId: NullableString,
  model: NullableString,
  updatedAt: Schema.String
})

const ThreadListOut = Schema.Struct({ threads: Schema.Array(ThreadListItem) })

const ThreadReadThread = Schema.Struct({
  threadId: Schema.String,
  projectId: Schema.String,
  title: Schema.String,
  status: Schema.String,
  settled: Schema.Boolean,
  archived: Schema.Boolean,
  parentThreadId: NullableString,
  pendingRequestCount: Schema.Number,
  pendingQuestionRequestIds: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  latestRunId: NullableString,
  activeRunId: NullableString,
  updatedAt: Schema.String
})

const TimelineItem = Schema.Struct({
  itemId: Schema.String,
  type: Schema.String,
  runId: NullableString,
  text: NullableString,
  updatedAt: Schema.String
})

const ThreadReadOut = Schema.Struct({
  thread: ThreadReadThread,
  items: Schema.Array(TimelineItem)
})

/** `t3_thread_read` with `view: "activity"`: every item, approvals included. */
const ThreadActivityOut = Schema.Struct({
  items: Schema.Array(Schema.Struct({
    position: Schema.Number,
    itemId: Schema.String,
    runId: NullableString,
    type: Schema.String,
    status: Schema.String,
    title: NullableString,
    text: NullableString
  }))
})

const ThreadLaunchOut = Schema.Struct({ threadId: Schema.String, runId: NullableString })

const ThreadSendOut = Schema.Struct({ runId: Schema.String, status: Schema.String, delivery: Schema.String })

const ThreadWaitOut = Schema.Struct({ status: Schema.String, timedOut: Schema.Boolean, runId: NullableString })

const ThreadInterruptOut = Schema.Struct({ status: Schema.String, runId: NullableString })

const PendingListOut = Schema.Struct({ requestIds: Schema.Array(Schema.String) })

const QuestionOption = Schema.Struct({
  label: Schema.String,
  value: Schema.optional(Schema.String)
})

const UserInputQuestion = Schema.Struct({
  id: Schema.String,
  header: Schema.optional(Schema.String),
  question: Schema.String,
  options: Schema.Array(QuestionOption),
  multiSelect: Schema.optional(Schema.Boolean),
  allowCustomAnswer: Schema.optional(Schema.Boolean)
})

const PendingReadOut = Schema.Struct({
  requestId: Schema.String,
  questions: Schema.Array(UserInputQuestion)
})

const Ignored = Schema.Unknown

const JsonRpcMessage = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Unknown),
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.Struct({ code: Schema.Number, message: Schema.String }))
})
type JsonRpcMessage = typeof JsonRpcMessage.Type

const ToolCallResult = Schema.Struct({
  isError: Schema.optional(Schema.Boolean),
  structuredContent: Schema.optional(Schema.Unknown),
  content: Schema.optional(Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })))
})

const ToolFailureText = Schema.fromJsonString(Schema.Struct({
  code: Schema.String,
  message: Schema.String
}))

const EventNotificationParams = Schema.Struct({
  eventId: Schema.optional(Schema.String),
  cursor: Schema.optional(Schema.String),
  data: Schema.optional(Schema.Unknown)
})

const MilestoneData = Schema.Struct({
  type: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  occurredAt: Schema.optional(Schema.String),
  runId: Schema.optional(Schema.String),
  outcome: Schema.optional(Schema.String),
  requestId: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.String)
})

const WsTicket = Schema.Struct({ ticket: Schema.String })

const WsMessage = Schema.Struct({
  _tag: Schema.String,
  requestId: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  exit: Schema.optional(Schema.Struct({ _tag: Schema.String }))
})

const decodeWith = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, operation: string) => {
  const decode = Schema.decodeUnknownEffect(schema)
  return (input: unknown): Effect.Effect<S["Type"], T3DecodeError> =>
    decode(input).pipe(Effect.mapError((e) => new T3DecodeError({ operation, issue: e.message })))
}

const parseJson = (operation: string) => decodeWith(Schema.fromJsonString(Schema.Unknown), operation)

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

const STATELESS_MCP_VERSION = "2026-07-28"
const LEGACY_MCP_VERSION = "2025-06-18"
const CLIENT_INFO = { name: "speakwithagents-gateway", version: "0.1.0" } as const
const RUNNING_STATUSES = new Set(["preparing", "queued", "starting", "running"])
/** T3's `t3_thread_wait` cap per call. */
const MAX_WAIT_SLICE_MS = 45_000
/** T3's `t3_thread_read` cap; the default is 500 characters, which cuts replies off. */
const MAX_CHARS_PER_ITEM = 20_000
const MAX_INTERRUPT_REASON = 2_000
/** Heartbeats arrive every 15 s; a stream silent for this long is treated as dead. */
const STREAM_IDLE_TIMEOUT = "45 seconds"
/** A cursor from no T3 boot: T3 then replays the milestones it still keeps (bounded by maxAgeMs). */
const BOOTSTRAP_CURSOR = "swa-bootstrap.0"
const BOOTSTRAP_MAX_AGE_MS = 12 * 60 * 60 * 1000
/** Replies that settled while the gateway was down are offered for this long after the fact. */
const RUN_SETTLED_BOOTSTRAP_MAX_AGE_MS = 6 * 60 * 60 * 1000
const PROJECT_CACHE_MS = 60_000
/** Activity items read to find a waiting approval (it is among the newest: the run is blocked on it). */
const APPROVAL_ACTIVITY_LIMIT = 40
const APPROVAL_ACTIVITY_CHARS = 1_000
const SEEN_EVENT_IDS = 1_000

export const PLACEHOLDER_SUMMARY = "Waiting for your input"
/** The request id of an approval whose real id this gateway never saw. */
export const UNKNOWN_REQUEST_ID = "pending"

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

const parseTime = (raw: string, fallbackMs: number): number => {
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : fallbackMs
}

/** A random v4 UUID from Effect's `Random`, so tests can seed it. */
export const randomUuid: Effect.Effect<string> = Effect.map(
  Effect.all(Array.from({ length: 16 }, () => Random.nextIntBetween(0, 255))),
  (bytes) => {
    const b = [...bytes]
    b[6] = (b[6]! & 0x0f) | 0x40
    b[8] = (b[8]! & 0x3f) | 0x80
    const h = b.map((x) => x.toString(16).padStart(2, "0")).join("")
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
  }
)

const normalizeAnswer = (s: string) =>
  s.toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z0-9' ]+/g, " ").replace(/\s+/g, " ").trim()

/** One question of a T3 user-input request (`t3_pending_request read`). */
export type T3Question = typeof UserInputQuestion.Type
type Question = T3Question

/** A negation just before an option's words ("not the weekly one", "no compact", "anything but red"). */
const NEGATED_BEFORE_RE =
  /(?:^| )(?:not|no|never|without|except|but|cannot|(?:do|does|did|is|are|was|were|has|have|had|should|would|could|must|need|wo|ca)n'?t)(?: [\w']+){0,2} $/

/**
 * T3 answers are keyed by question id; a choice answer is the option's `value` (or its label when
 * it has none), a multi-select answer is a list. A spoken answer picks the options it names (an
 * option preceded by a negation does not count). With options and no match, `null` (unless the
 * question takes free text): the caller says the options again instead of guessing.
 */
export const answerForQuestion = (question: Question, spoken: string): string | ReadonlyArray<string> | null => {
  const said = normalizeAnswer(spoken)
  const matches = question.options.filter((o) => {
    const label = normalizeAnswer(o.label)
    if (label.length === 0) return false
    const re = new RegExp(`(?:^| )${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+")}(?:$| )`, "g")
    for (const m of said.matchAll(re)) {
      const before = said.slice(0, m.index + (m[0].startsWith(" ") ? 1 : 0))
      if (!NEGATED_BEFORE_RE.test(before)) return true
    }
    return false
  })
  const pick = (o: (typeof matches)[number]) => o.value ?? o.label.trim()
  const freeText = question.options.length === 0 || question.allowCustomAnswer === true
  if (question.multiSelect) return matches.length > 0 ? matches.map(pick) : freeText ? [spoken.trim()] : null
  if (matches.length === 1) return pick(matches[0]!)
  // A label inside a longer matching one does not count ("weekly forecast" over "weekly");
  // two separate options named ("red or blue") is no answer rather than a guess.
  if (matches.length > 1) {
    const labels = matches.map((o) => normalizeAnswer(o.label))
    const outer = matches.filter((_, i) => !labels.some((l, j) => j !== i && l !== labels[i] && l.includes(labels[i]!)))
    return outer.length === 1 ? pick(outer[0]!) : null
  }
  return freeText ? spoken.trim() : null
}

/** Answers by question id, as T3's `t3_pending_request respond` takes them. */
export type QuestionAnswers = Readonly<Record<string, string | ReadonlyArray<string>>>

/**
 * The request's first question not in `answered`, as the gateway shows and speaks it; null when
 * every question is answered (or there are none).
 */
export const currentQuestionOf = (
  requestId: string,
  questions: ReadonlyArray<Question>,
  answered: QuestionAnswers = {}
): CurrentQuestion | null => {
  const index = questions.findIndex((q) => !Object.hasOwn(answered, q.id))
  const question = questions[index]
  if (!question) return null
  return {
    questionId: question.id,
    pending: new PendingQuestion({
      requestId,
      kind: "user_input",
      summary: question.question || question.header || PLACEHOLDER_SUMMARY,
      options: question.options.map((o) => o.label)
    }),
    freeText: question.options.length === 0 || question.allowCustomAnswer === true,
    index: index + 1,
    total: questions.length
  }
}

const questionToPending = (
  requestId: string,
  questions: ReadonlyArray<Question>,
  answered: QuestionAnswers = {}
): PendingQuestion | null => currentQuestionOf(requestId, questions, answered)?.pending ?? null

/**
 * One spoken answer applied to the request's first unanswered question. `answers` are the
 * answers kept so far plus this one (kept answers to questions the request no longer has are
 * dropped); `next` the question to ask now, null when all are answered. Null when the words name
 * none of the question's options.
 */
export const applyAnswer = (
  requestId: string,
  questions: ReadonlyArray<Question>,
  kept: QuestionAnswers,
  spoken: string
): { readonly answers: QuestionAnswers; readonly next: CurrentQuestion | null } | null => {
  const answers: Record<string, string | ReadonlyArray<string>> = {}
  for (const q of questions) if (Object.hasOwn(kept, q.id)) answers[q.id] = kept[q.id]!
  const current = questions.find((q) => !Object.hasOwn(answers, q.id))
  if (current) {
    const value = answerForQuestion(current, spoken)
    if (value === null) return null
    answers[current.id] = value
  }
  return { answers, next: currentQuestionOf(requestId, questions, answers) }
}

/** T3 refuses `restart` on a thread with no running turn with this message. */
const isNoSteerableRun = (e: T3Error) =>
  e._tag === "T3ToolError" && e.code === "thread_not_sendable" && /no running turn|Send with mode/i.test(e.message)

// ---------------------------------------------------------------------------------------------
// Live client
// ---------------------------------------------------------------------------------------------

export interface LiveT3Options {
  readonly origin: string
  readonly mcpTokenFile: string
  readonly wsBearerFile: string
}

interface Tokens {
  readonly mcp: string
  readonly ws: string
}

interface PendingState {
  /** threadId -> the pending request this gateway knows about. */
  readonly byThread: ReadonlyMap<string, PendingQuestion>
  /** Recently resolved request ids, newest last (guards against out-of-order replays). */
  readonly resolved: ReadonlyArray<string>
}

/**
 * Builds the live T3 Code client:
 * - tools over MCP Streamable HTTP (session protocol 2025-06-18; re-initialized when T3 restarts);
 * - live milestones over SEP-3415 `events/stream` (stateless protocol 2026-07-28), one stream per
 *   milestone type, resumed from the last cursor with capped exponential backoff;
 * - permission approvals over T3's WebSocket RPC (`orchestration.dispatchCommand`), which MCP
 *   cannot answer.
 * Token files are re-read on every reconnect and after a 401, so rotated tokens are picked up.
 */
export const makeLiveT3Client = Effect.fn("T3Client.makeLive")(function*(options: LiveT3Options) {
  const fs = yield* FileSystem.FileSystem
  const http = yield* HttpClient.HttpClient
  const wsConstructor = yield* Socket.WebSocketConstructor
  const endpoint = new URL("/mcp", options.origin).href

  const readToken = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map((s) => s.trim()),
      Effect.mapError((e) => new T3TransportError({ operation: "read token", reason: `${file}: ${e.message}` }))
    )
  const loadTokens = Effect.gen(function*() {
    const mcp = yield* readToken(options.mcpTokenFile)
    const ws = yield* readToken(options.wsBearerFile).pipe(Effect.orElseSucceed(() => mcp))
    return { mcp, ws } satisfies Tokens
  })

  if (!(yield* fs.exists(options.mcpTokenFile).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* new GatewayUnavailable({
      reason:
        `T3 MCP token file not found at ${options.mcpTokenFile}. Run with --demo or configure T3_MCP_TOKEN_FILE.`
    })
  }
  const tokensRef = yield* Ref.make<Tokens>(yield* loadTokens.pipe(Effect.mapError(toUnavailable)))
  const reloadTokens = loadTokens.pipe(
    Effect.flatMap((t) => Ref.set(tokensRef, t)),
    Effect.tapError((e) => Effect.logWarning(`[t3] ${t3ErrorReason(e)}`)),
    Effect.ignore
  )

  const sessionRef = yield* Ref.make<Option.Option<string>>(Option.none())
  const connectLock = yield* Semaphore.make(1)
  const nextIdRef = yield* Ref.make(1)
  const nextId = Ref.getAndUpdate(nextIdRef, (n) => n + 1)

  const post = (operation: string, body: unknown, headers: Record<string, string>) =>
    Effect.gen(function*() {
      const { mcp } = yield* Ref.get(tokensRef)
      return yield* http.execute(
        HttpClientRequest.post(endpoint).pipe(
          HttpClientRequest.setHeaders({
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${mcp}`,
            ...headers
          }),
          HttpClientRequest.bodyJsonUnsafe(body)
        )
      ).pipe(Effect.mapError((e) => new T3TransportError({ operation, reason: e.message })))
    })

  /** The JSON-RPC messages in a response body, whether it is plain JSON or an SSE stream. */
  const responseMessages = (
    operation: string,
    res: HttpClientResponse.HttpClientResponse
  ): Stream.Stream<JsonRpcMessage, T3Error> => {
    const decodeMessage = (raw: string) =>
      parseJson(operation)(raw).pipe(Effect.flatMap(decodeWith(JsonRpcMessage, operation)))
    const contentType = res.headers["content-type"] ?? ""
    if (!contentType.includes("text/event-stream")) {
      return Stream.fromEffect(
        res.text.pipe(Effect.mapError((e) => new T3TransportError({ operation, reason: e.message })))
      ).pipe(
        Stream.filter((body) => body.trim().length > 0),
        Stream.mapEffect(decodeMessage)
      )
    }
    return res.stream.pipe(
      Stream.decodeText,
      Stream.pipeThroughChannel(Sse.decode()),
      Stream.mapError((e) =>
        new T3TransportError({ operation, reason: "message" in e ? String(e.message) : `SSE ${e._tag}` })
      ),
      Stream.filter((event) => event.data.trim().length > 0),
      Stream.mapEffect((event) => decodeMessage(event.data))
    )
  }

  const statusError = (operation: string, res: HttpClientResponse.HttpClientResponse) =>
    res.text.pipe(
      Effect.orElseSucceed(() => ""),
      Effect.flatMap((body) =>
        Effect.fail(
          new T3TransportError({ operation, reason: body.slice(0, 300) || "request refused", status: res.status })
        )
      )
    )

  const initialize = Effect.scoped(
    Effect.gen(function*() {
      const id = yield* nextId
      const res = yield* post("initialize", {
        jsonrpc: "2.0",
        id,
        method: "initialize",
        params: { protocolVersion: LEGACY_MCP_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }
      }, {})
      if (res.status === 401 || res.status === 403) {
        yield* reloadTokens
        return yield* statusError("initialize", res)
      }
      if (res.status < 200 || res.status >= 300) return yield* statusError("initialize", res)
      const sid = res.headers["mcp-session-id"]
      yield* Stream.runDrain(responseMessages("initialize", res))
      const sessionHeaders: Record<string, string> = sid
        ? { "mcp-session-id": sid, "mcp-protocol-version": LEGACY_MCP_VERSION }
        : {}
      const ack = yield* post("initialized", { jsonrpc: "2.0", method: "notifications/initialized" }, sessionHeaders)
      yield* ack.text.pipe(Effect.ignore)
      return Option.fromNullishOr(sid)
    })
  )

  /** Session headers, initializing the MCP session once (concurrent callers share it). */
  const sessionHeaders = connectLock.withPermits(1)(
    Effect.gen(function*() {
      let sid = yield* Ref.get(sessionRef)
      if (Option.isNone(sid)) {
        sid = yield* initialize
        yield* Ref.set(sessionRef, sid.pipe(Option.orElse(() => Option.some(""))))
      }
      return Option.match(sid, {
        onNone: (): Record<string, string> => ({}),
        onSome: (s): Record<string, string> =>
          s ? { "mcp-session-id": s, "mcp-protocol-version": LEGACY_MCP_VERSION } : {}
      })
    })
  )

  class SessionLost extends Data.TaggedError("SessionLost")<{ readonly status: number }> {}

  const callToolOnce = (name: string, args: Record<string, unknown>) =>
    Effect.scoped(
      Effect.gen(function*() {
        const headers = yield* sessionHeaders
        const id = yield* nextId
        const res = yield* post(name, {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args }
        }, headers)
        // 404/400: T3 restarted and forgot the session. 401/403: the token was rotated.
        if (res.status === 404 || res.status === 400 || res.status === 401 || res.status === 403) {
          yield* res.text.pipe(Effect.ignore)
          yield* Ref.set(sessionRef, Option.none())
          if (res.status === 401 || res.status === 403) yield* reloadTokens
          return yield* new SessionLost({ status: res.status })
        }
        if (res.status < 200 || res.status >= 300) return yield* statusError(name, res)
        const reply = yield* responseMessages(name, res).pipe(
          Stream.filter((m) => m.id === id),
          Stream.runHead
        )
        if (Option.isNone(reply)) {
          return yield* new T3TransportError({ operation: name, reason: "empty MCP response" })
        }
        const msg = reply.value
        if (msg.error) {
          return yield* new T3ToolError({ tool: name, code: String(msg.error.code), message: msg.error.message })
        }
        const result = yield* decodeWith(ToolCallResult, name)(msg.result ?? {})
        const text = result.content?.find((c) => c.type === "text")?.text
        if (result.isError) {
          const failure = text === undefined
            ? Option.none()
            : yield* Schema.decodeUnknownEffect(ToolFailureText)(text).pipe(Effect.option)
          return yield* Option.match(failure, {
            onNone: () => new T3ToolError({ tool: name, code: "tool_error", message: text ?? "unknown error" }),
            onSome: (f) => new T3ToolError({ tool: name, code: f.code, message: f.message })
          })
        }
        if (result.structuredContent !== undefined) return result.structuredContent
        // Tools without an output schema (t3_pending_request) may answer only with JSON text.
        return text === undefined ? {} : yield* parseJson(name)(text)
      })
    )

  /** Calls a T3 tool and decodes its structured result. Re-initializes the session once if lost. */
  const callTool = <S extends Schema.Top & { readonly DecodingServices: never }>(
    name: string,
    args: Record<string, unknown>,
    schema: S
  ): Effect.Effect<S["Type"], T3Error> =>
    callToolOnce(name, args).pipe(
      Effect.catchTag("SessionLost", () => callToolOnce(name, args)),
      Effect.catchTag("SessionLost", (e) =>
        Effect.fail(new T3TransportError({ operation: name, reason: "MCP session refused twice", status: e.status }))),
      Effect.flatMap(decodeWith(schema, name)),
      // Every failed T3 call is logged with the tool, T3's own error text and the argument names.
      Effect.tapError((e) =>
        isNoSteerableRun(e)
          // Expected: "restart" on a thread with no running turn; sendMessage falls back.
          ? Effect.logDebug(`[t3] ${name}: no running turn to restart; falling back`)
          : Effect.logWarning(`[t3] ${name} failed: ${t3ErrorReason(e)} (args: ${Object.keys(args).join(", ")})`)
      ),
      Effect.withSpan("t3.callTool", { attributes: { tool: name } })
    )

  // ----- projects (names cached briefly; listing threads needs them every time) -----

  const projectCacheRef = yield* Ref.make<{ readonly atMs: number; readonly projects: ReadonlyArray<T3ProjectSummary> }>(
    { atMs: 0, projects: [] }
  )
  const fetchProjects = callTool("t3_project_list", { limit: 100 }, ProjectListOut).pipe(
    Effect.map((out) => out.projects.map((p) => ({ projectId: p.id, name: p.title, path: p.workspaceRoot }))),
    Effect.tap((projects) =>
      Clock.currentTimeMillis.pipe(Effect.flatMap((atMs) => Ref.set(projectCacheRef, { atMs, projects })))
    )
  )
  const projectNames = (needed: ReadonlyArray<string>) =>
    Effect.gen(function*() {
      const now = yield* Clock.currentTimeMillis
      const cached = yield* Ref.get(projectCacheRef)
      const fresh = now - cached.atMs < PROJECT_CACHE_MS &&
        needed.every((id) => cached.projects.some((p) => p.projectId === id))
      const projects = fresh ? cached.projects : yield* fetchProjects
      return new Map(projects.map((p) => [p.projectId, p.name]))
    })

  /**
   * The model to launch with in a project when the caller named none: the project's default
   * model, else the model of its most recent thread (what the user already runs there). `null`
   * when neither exists (T3 then uses the project default, or refuses with its own error).
   */
  const modelFor = (projectId: string) =>
    Effect.gen(function*() {
      const projects = yield* callTool("t3_project_list", { limit: 100 }, ProjectListOut)
      const fromProject = projects.projects.find((p) => p.id === projectId)?.defaultModelSelection
      if (fromProject) return { instanceId: fromProject.instanceId, model: fromProject.model }
      const recent = yield* callTool("t3_thread_list", { projectId, limit: 20 }, ThreadListOut)
      const used = recent.threads.find((t) => t.providerInstanceId && t.model)
      return used?.providerInstanceId && used.model ? { instanceId: used.providerInstanceId, model: used.model } : null
    })

  // ----- pending requests (questions from t3_pending_request; approvals from thread activity) -----

  const pendingRef = yield* Ref.make<PendingState>({ byThread: new Map(), resolved: [] })
  /**
   * threadId -> the answers given so far to that thread's open request of several questions.
   * In memory only: after a restart the questions are asked again from the first.
   */
  const keptAnswersRef = yield* Ref.make<ReadonlyMap<string, { readonly requestId: string; readonly answers: QuestionAnswers }>>(
    new Map()
  )
  /**
   * Answers are read, applied and kept one at a time (a read-modify-write of `keptAnswersRef`
   * around an awaited read). One lock for all threads: answers are rare and short.
   */
  const answerLock = yield* Semaphore.make(1)

  const keptAnswers = (threadId: string, requestId: string) =>
    Effect.map(Ref.get(keptAnswersRef), (m): QuestionAnswers => {
      const kept = m.get(threadId)
      return kept?.requestId === requestId ? kept.answers : {}
    })

  /** Drops the thread's kept answers: those of `requestId`, or (null) whatever request they were for. */
  const dropAnswers = (threadId: string, requestId: string | null) =>
    Ref.update(keptAnswersRef, (m) => {
      const kept = m.get(threadId)
      if (!kept || (requestId !== null && kept.requestId !== requestId)) return m
      const next = new Map(m)
      next.delete(threadId)
      return next
    })

  const rememberPending = (threadId: string, pending: PendingQuestion) =>
    Effect.gen(function*() {
      // Answers kept for another request of this thread belong to a request that was replaced.
      const kept = (yield* Ref.get(keptAnswersRef)).get(threadId)
      if (kept && kept.requestId !== pending.requestId) yield* dropAnswers(threadId, null)
      yield* Ref.update(pendingRef, (s) =>
        s.resolved.includes(pending.requestId) ? s : { ...s, byThread: new Map(s.byThread).set(threadId, pending) })
    })

  const forgetPending = (threadId: string, requestId: string | null) =>
    Effect.andThen(
      dropAnswers(threadId, requestId),
      Ref.update(pendingRef, (s) => {
        const current = s.byThread.get(threadId)
        const byThread = new Map(s.byThread)
        if (current && (requestId === null || current.requestId === requestId)) byThread.delete(threadId)
        const resolved = requestId === null ? s.resolved : [...s.resolved, requestId].slice(-SEEN_EVENT_IDS)
        return { byThread, resolved }
      })
    )

  const readRequest = (threadId: string, requestId: string) =>
    callTool("t3_pending_request", { action: "read", threadId, requestId }, PendingReadOut)

  const readQuestion = (threadId: string, requestId: string) =>
    readRequest(threadId, requestId).pipe(
      Effect.flatMap((q) =>
        Effect.map(keptAnswers(threadId, q.requestId), (kept) => questionToPending(q.requestId, q.questions, kept))
      )
    )

  const approvalToPending = (a: DescribedApproval) =>
    new PendingQuestion({
      requestId: a.requestId,
      kind: "approval",
      summary: a.summary,
      options: [],
      ...(a.detail === null ? {} : { detail: a.detail })
    })

  /**
   * Describes a waiting approval from the thread's activity (`t3_pending_request` does not list
   * approvals). With a known request id, only that request is described. Without one (an approval
   * that started before this gateway was watching), only a sole waiting approval is taken: its id
   * and its description come from the same item, so what is announced is what an answer approves.
   */
  const describeApproval = (threadId: string, known: PendingQuestion | undefined) =>
    callTool("t3_thread_read", {
      threadId,
      view: "activity",
      limit: APPROVAL_ACTIVITY_LIMIT,
      maxCharsPerItem: APPROVAL_ACTIVITY_CHARS
    }, ThreadActivityOut).pipe(
      Effect.map((out): PendingQuestion | null => {
        const items: ReadonlyArray<ActivityItem> = out.items.map((i) => ({
          ...i,
          runId: i.runId ?? null,
          title: i.title ?? null,
          text: i.text ?? null
        }))
        const approvals = waitingApprovals(items)
        if (known !== undefined && known.requestId !== UNKNOWN_REQUEST_ID) {
          const match = approvals.find((a) => a.requestId === known.requestId)
          return match ? approvalToPending(match) : null
        }
        return approvals.length === 1 ? approvalToPending(approvals[0]!) : null
      })
    )

  /** The pending request of a thread T3 reports as waiting for input. */
  const resolvePending = (
    threadId: AgentId,
    waiting: boolean,
    questionIds: ReadonlyArray<string> | undefined
  ): Effect.Effect<PendingQuestion | null> =>
    Effect.gen(function*() {
      if (!waiting) {
        yield* forgetPending(threadId, null)
        return null
      }
      const cached = (yield* Ref.get(pendingRef)).byThread.get(threadId)
      if (cached && cached.summary !== PLACEHOLDER_SUMMARY) return cached
      const lookup = Effect.gen(function*() {
        if (cached?.kind === "approval") return (yield* describeApproval(threadId, cached)) ?? cached
        const ids = questionIds ??
          (yield* callTool("t3_pending_request", { action: "list", threadId }, PendingListOut)).requestIds
        const questionId = cached?.kind === "user_input" ? cached.requestId : ids[0]
        // No user-input request although T3 says it waits: an approval this gateway never saw.
        if (questionId === undefined) return (yield* describeApproval(threadId, undefined)) ?? cached ?? null
        return (yield* readQuestion(threadId, questionId)) ?? cached ?? null
      })
      const found = yield* lookup.pipe(
        Effect.tapError((e) => Effect.logDebug(`[t3] pending request of ${threadId}: ${t3ErrorReason(e)}`)),
        Effect.orElseSucceed(() => cached ?? null)
      )
      const pending = found ?? new PendingQuestion({
        requestId: UNKNOWN_REQUEST_ID,
        kind: "approval",
        summary: PLACEHOLDER_SUMMARY,
        options: []
      })
      yield* rememberPending(threadId, pending)
      return pending
    })

  const summaryOf = (
    t: {
      readonly threadId: string
      readonly projectId: string
      readonly title: string
      readonly status: string
      readonly settled: boolean
      readonly parentThreadId?: string | null | undefined
      readonly latestRunId?: string | null | undefined
      readonly activeRunId?: string | null | undefined
      readonly updatedAt: string
    },
    extra: {
      readonly projectName: string
      readonly pending: PendingQuestion | null
      readonly archived: boolean
      readonly nowMs: number
    }
  ): T3ThreadSummary => ({
    threadId: AgentId.make(t.threadId),
    projectId: t.projectId,
    projectName: extra.projectName,
    title: t.title,
    status: mapT3Status(t.status, extra.pending !== null),
    pending: extra.pending,
    updatedAtMs: parseTime(t.updatedAt, extra.nowMs),
    settled: t.settled,
    archived: extra.archived,
    parentThreadId: t.parentThreadId ?? null,
    latestRunId: t.activeRunId ?? t.latestRunId ?? null
  })

  // ----- live milestones -----

  const milestonePubSub = yield* PubSub.unbounded<T3MilestoneEvent>()
  const seenEventIdsRef = yield* Ref.make<ReadonlyArray<string>>([])
  const startedAtMs = yield* Clock.currentTimeMillis

  /** Applies one milestone: updates the pending cache, then publishes unless it is old news. */
  const handleMilestone = (eventName: string, data: typeof MilestoneData.Type) =>
    Effect.gen(function*() {
      if (data.threadId === null) return
      const threadId = AgentId.make(data.threadId)
      // Replayed on the first connection (bootstrap): it happened while this gateway was down.
      // It is published marked as a replay, so the hub offers it as a banner and never speaks it.
      const replay = data.occurredAt !== undefined && parseTime(data.occurredAt, startedAtMs) < startedAtMs
      const mark = replay ? { replay: true } : {}
      if (eventName === "thread.needs_input") {
        const requestId = data.requestId ?? ""
        const kind = data.kind === "approval" ? "approval" : "user_input"
        if ((yield* Ref.get(pendingRef)).resolved.includes(requestId)) return
        yield* rememberPending(threadId, new PendingQuestion({ requestId, kind, summary: PLACEHOLDER_SUMMARY, options: [] }))
        yield* PubSub.publish(milestonePubSub, { _tag: "NeedsInput", threadId, requestId, kind, ...mark })
      } else if (eventName === "thread.input_resolved") {
        const requestId = data.requestId ?? ""
        yield* forgetPending(threadId, requestId)
        yield* PubSub.publish(milestonePubSub, { _tag: "InputResolved", threadId, requestId, ...mark })
      } else if (eventName === "thread.run_settled") {
        yield* PubSub.publish(milestonePubSub, {
          _tag: "RunSettled",
          threadId,
          runId: data.runId ?? "",
          outcome: data.outcome ?? "completed",
          ...mark
        })
      }
    })

  class StreamEnded extends Data.TaggedError("StreamEnded")<{ readonly reason: string }> {}

  /**
   * One `events/stream` connection. Succeeds when an established stream ends (T3 closed it,
   * restarted, or went silent); fails only when it could not be established, so the caller's
   * backoff grows only across consecutive failed connects.
   */
  const streamOnce = (
    eventName: string,
    cursorRef: Ref.Ref<string | null>,
    maxAgeMs: number | undefined
  ) =>
    Effect.scoped(
      Effect.gen(function*() {
        yield* reloadTokens
        const cursor = yield* Ref.get(cursorRef)
        const id = yield* nextId
        const res = yield* post(`events/stream ${eventName}`, {
          jsonrpc: "2.0",
          id,
          method: "events/stream",
          params: {
            name: eventName,
            arguments: {},
            cursor,
            heartbeatMs: 15_000,
            ...(maxAgeMs === undefined ? {} : { maxAgeMs }),
            _meta: {
              "io.modelcontextprotocol/protocolVersion": STATELESS_MCP_VERSION,
              "io.modelcontextprotocol/clientInfo": CLIENT_INFO,
              "io.modelcontextprotocol/clientCapabilities": {}
            }
          }
        }, {
          "mcp-protocol-version": STATELESS_MCP_VERSION,
          "mcp-method": "events/stream",
          "mcp-name": eventName
        })
        if (res.status < 200 || res.status >= 300) return yield* statusError(`events/stream ${eventName}`, res)
        const established = yield* Ref.make(false)
        const ended = yield* responseMessages(`events/stream ${eventName}`, res).pipe(
          Stream.timeout(STREAM_IDLE_TIMEOUT),
          Stream.runForEach((msg) =>
            Effect.gen(function*() {
              if (msg.error) {
                return yield* new T3ToolError({
                  tool: `events/stream ${eventName}`,
                  code: String(msg.error.code),
                  message: msg.error.message
                })
              }
              if (!msg.method) return
              yield* Ref.set(established, true)
              const params = yield* decodeWith(EventNotificationParams, `events/stream ${eventName}`)(msg.params ?? {})
              if (params.cursor !== undefined) yield* Ref.set(cursorRef, params.cursor)
              if (msg.method === "notifications/events/terminated" || msg.method === "notifications/events/error") {
                return yield* new StreamEnded({ reason: msg.method })
              }
              if (msg.method !== "notifications/events/event") return
              if (params.eventId !== undefined) {
                const eventId = params.eventId
                // One atomic check-and-add: three streams share this set.
                const fresh = yield* Ref.modify(seenEventIdsRef, (seen) =>
                  seen.includes(eventId)
                    ? [false, seen]
                    : [true, [...seen, eventId].slice(-SEEN_EVENT_IDS)])
                if (!fresh) return
              }
              const data = yield* Schema.decodeUnknownEffect(MilestoneData)(params.data).pipe(Effect.option)
              if (Option.isNone(data)) {
                // Not silent: the payload is logged so a T3 change is visible, and the cursor moved on.
                return yield* Effect.logWarning(
                  `[t3] ${eventName}: undecodable milestone ${JSON.stringify(params.data).slice(0, 400)}`
                )
              }
              yield* handleMilestone(eventName, data.value)
            })
          ),
          Effect.as("closed by T3"),
          Effect.catchTag("StreamEnded", (e) => Effect.succeed(e.reason)),
          Effect.catch((e) =>
            Ref.get(established).pipe(
              Effect.flatMap((ok) => (ok ? Effect.succeed(t3ErrorReason(e)) : Effect.fail(e)))
            )
          )
        )
        yield* Effect.logDebug(`[t3] ${eventName} stream ended (${ended}); reconnecting`)
      })
    )

  const reconnectBackoff = Schedule.min([Schedule.exponential("500 millis", 2), Schedule.spaced("20 seconds")])

  const runEventStream = (eventName: string, bootstrapMaxAgeMs: number) =>
    Effect.gen(function*() {
      const cursorRef = yield* Ref.make<string | null>(BOOTSTRAP_CURSOR)
      const firstRef = yield* Ref.make(true)
      const connect = Effect.gen(function*() {
        // Only the first bootstrap connection asks for history; reconnects resume from the cursor.
        const first = yield* Ref.getAndSet(firstRef, false)
        yield* streamOnce(eventName, cursorRef, first ? bootstrapMaxAgeMs : undefined)
      })
      yield* connect.pipe(
        Effect.tapError((e) => Effect.logDebug(`[t3] ${eventName} connect failed: ${t3ErrorReason(e)}`)),
        Effect.retry(reconnectBackoff),
        Effect.andThen(Effect.sleep("250 millis")),
        Effect.forever
      )
    }).pipe(Effect.forkScoped)

  // All three replay what T3 kept from while the gateway was down (bounded by age).
  yield* runEventStream("thread.run_settled", RUN_SETTLED_BOOTSTRAP_MAX_AGE_MS)
  yield* runEventStream("thread.needs_input", BOOTSTRAP_MAX_AGE_MS)
  yield* runEventStream("thread.input_resolved", BOOTSTRAP_MAX_AGE_MS)

  // ----- approvals over WebSocket RPC -----

  const dispatchApproval = (threadId: string, requestId: string, decision: "accept" | "decline") =>
    Effect.scoped(
      Effect.gen(function*() {
        const { ws: bearer } = yield* Ref.get(tokensRef)
        const ticketRes = yield* http.execute(
          HttpClientRequest.post(new URL("/api/auth/websocket-ticket/rpc", options.origin).href).pipe(
            HttpClientRequest.bearerToken(bearer)
          )
        ).pipe(Effect.mapError((e) => new T3TransportError({ operation: "websocket ticket", reason: e.message })))
        if (ticketRes.status === 401 || ticketRes.status === 403) yield* reloadTokens
        if (ticketRes.status < 200 || ticketRes.status >= 300) return yield* statusError("websocket ticket", ticketRes)
        const ticketJson = yield* ticketRes.json.pipe(
          Effect.mapError((e) => new T3TransportError({ operation: "websocket ticket", reason: e.message }))
        )
        const { ticket } = yield* decodeWith(WsTicket, "websocket ticket")(ticketJson)
        const wsUrl = new URL("/ws", options.origin.replace(/^http/, "ws"))
        wsUrl.searchParams.set("orchestrationProtocol", "2")
        wsUrl.searchParams.set("wsTicket", ticket)

        const socket = yield* Socket.makeWebSocket(wsUrl.href, { openTimeout: "10 seconds" }).pipe(
          Effect.provideService(Socket.WebSocketConstructor, wsConstructor)
        )
        const toTransport = (e: { readonly message: string }) =>
          new T3TransportError({ operation: "approval websocket", reason: e.message })
        const reader = yield* socket.reader.pipe(Effect.mapError(toTransport))
        const writer = yield* socket.writer
        const rpcId = "1"
        yield* writer.write(JSON.stringify({
          _tag: "Request",
          id: rpcId,
          tag: "orchestration.dispatchCommand",
          payload: { type: "runtime-request.respond", commandId: yield* randomUuid, threadId, requestId, decision },
          headers: []
        })).pipe(Effect.mapError(toTransport))

        const decoder = new TextDecoder()
        const awaitExit: Effect.Effect<void, T3Error> = reader.pull.pipe(
          Effect.mapError(toTransport),
          Effect.flatMap((frames) =>
            Effect.gen(function*() {
              for (const frame of frames) {
                const raw = typeof frame === "string" ? frame : decoder.decode(frame)
                const json = yield* parseJson("approval websocket")(raw)
                const list = Array.isArray(json) ? json : [json]
                for (const item of list) {
                  const m = yield* decodeWith(WsMessage, "approval websocket")(item)
                  if (m._tag !== "Exit" || String(m.requestId) !== rpcId) continue
                  if (m.exit?._tag === "Success") return true
                  return yield* new T3ToolError({
                    tool: "runtime-request.respond",
                    code: "rpc_failure",
                    message: JSON.stringify(item).slice(0, 500)
                  })
                }
              }
              return false
            })
          ),
          Effect.flatMap((done) => (done ? Effect.void : awaitExit))
        )
        yield* awaitExit.pipe(
          Effect.timeoutOrElse({
            duration: "15 seconds",
            orElse: () =>
              Effect.fail(new T3TransportError({ operation: "approval websocket", reason: "no reply in 15 s" }))
          })
        )
      })
    )

  // ----- sends -----

  const send = (args: {
    readonly threadId: AgentId
    readonly message: string
    readonly mode: "auto" | "queue" | "restart"
    readonly freshContext?: boolean | undefined
  }) =>
    Effect.gen(function*() {
      const out = yield* callTool("t3_thread_send", {
        threadId: args.threadId,
        message: args.message,
        mode: args.mode,
        ...(args.freshContext ? { freshContext: true } : {}),
        clientRequestId: `swa-${yield* randomUuid}`
      }, ThreadSendOut)
      return { runId: out.runId }
    })

  const interrupt = (threadId: AgentId, reason: string) =>
    callTool("t3_thread_interrupt", { threadId, reason: reason.slice(0, MAX_INTERRUPT_REASON) }, ThreadInterruptOut)

  const service: T3Client["Service"] = {
    listProjects: () => fetchProjects.pipe(Effect.mapError(toUnavailable)),

    createProject: ({ title, workspaceRoot, defaultModelSelection }) =>
      Effect.gen(function*() {
        // T3 rejects a default model on create ("set defaultModelSelection afterwards with
        // t3_project_update"), so the project is created first and given its model second.
        const out = yield* callTool("t3_project_create", {
          title,
          workspaceRoot,
          createWorkspaceRootIfMissing: true
        }, ProjectCreateOut)
        yield* callTool("t3_project_update", { projectId: out.id, defaultModelSelection }, Ignored)
        yield* Ref.set(projectCacheRef, { atMs: 0, projects: [] })
        return out.id
      }).pipe(Effect.mapError(toUnavailable)),

    listThreads: (opts = {}) =>
      Effect.gen(function*() {
        const out = yield* callTool("t3_thread_list", {
          ...(opts.projectId ? { projectId: opts.projectId } : { allProjects: true }),
          ...(opts.titleContains ? { titleContains: opts.titleContains } : {}),
          limit: opts.limit ?? 100
        }, ThreadListOut)
        const names = yield* projectNames(out.threads.map((t) => t.projectId))
        const nowMs = yield* Clock.currentTimeMillis
        return yield* Effect.forEach(out.threads, (t) =>
          resolvePending(AgentId.make(t.threadId), t.waitingForInput === true, undefined).pipe(
            Effect.map((pending) =>
              summaryOf(t, { projectName: names.get(t.projectId) ?? "T3", pending, archived: false, nowMs })
            )
          ), { concurrency: 4 })
      }).pipe(Effect.mapError(toUnavailable)),

    getThread: (threadId) =>
      Effect.gen(function*() {
        const out = yield* callTool("t3_thread_read", { threadId, limit: 1 }, ThreadReadOut)
        const t = out.thread
        const names = yield* projectNames([t.projectId])
        const pending = yield* resolvePending(
          AgentId.make(t.threadId),
          t.pendingRequestCount > 0,
          t.pendingQuestionRequestIds ?? undefined
        )
        return summaryOf(t, {
          projectName: names.get(t.projectId) ?? "T3",
          pending,
          archived: t.archived,
          nowMs: yield* Clock.currentTimeMillis
        })
      }).pipe(Effect.mapError(toUnavailable)),

    readThreadMessages: (threadId, limit = 12) =>
      Effect.gen(function*() {
        const out = yield* callTool("t3_thread_read", {
          threadId,
          view: "messages",
          limit,
          maxCharsPerItem: MAX_CHARS_PER_ITEM
        }, ThreadReadOut)
        const nowMs = yield* Clock.currentTimeMillis
        return out.items
          .filter((item) => item.type === "user_message" || item.type === "assistant_message")
          .map((item): T3MessageItem => ({
            id: item.itemId,
            role: item.type === "user_message" ? "user" : "assistant",
            text: item.text ?? "",
            createdAtMs: parseTime(item.updatedAt, nowMs),
            runId: item.runId ?? null
          }))
      }).pipe(Effect.mapError(toUnavailable)),

    readThreadActivity: (threadId, opts) =>
      callTool("t3_thread_read", {
        threadId,
        view: "activity",
        limit: Math.min(100, opts?.limit ?? 30),
        maxCharsPerItem: Math.min(MAX_CHARS_PER_ITEM, opts?.maxChars ?? 400)
      }, ThreadActivityOut).pipe(
        Effect.map((out) =>
          out.items
            .map((i): ActivityItem => ({ ...i, runId: i.runId ?? null, title: i.title ?? null, text: i.text ?? null }))
            .sort((a, b) => a.position - b.position)
        ),
        Effect.mapError(toUnavailable)
      ),

    launchThread: ({ projectId, title, message, modelSelection, runtimeMode, scratch }) =>
      Effect.gen(function*() {
        // T3 refuses a launch with no model when the target (always, for a Scratch folder) has
        // no default model, so pick one explicitly.
        const model = modelSelection ?? (yield* modelFor(projectId))
        const out = yield* callTool("t3_thread_launch", {
          ...(scratch ? { scratch: true } : { projectId }),
          title,
          ...(model ? { modelSelection: model } : {}),
          ...(runtimeMode ? { runtimeMode } : {}),
          interactionMode: "default",
          message,
          clientRequestId: `swa-${yield* randomUuid}`
        }, ThreadLaunchOut)
        return AgentId.make(out.threadId)
      }).pipe(Effect.mapError(toUnavailable)),

    sendMessage: ({ threadId, message, mode, freshContext }) =>
      Effect.gen(function*() {
        if (mode === "queue" || freshContext) {
          // T3 turns a fresh-context restart into a queued turn by itself.
          return yield* send({ threadId, message, mode, freshContext })
        }
        return yield* send({ threadId, message, mode: "restart" }).pipe(
          Effect.catchIf(isNoSteerableRun, () =>
            // Nothing T3 can restart. If a turn is still active (waiting on an approval or a
            // sub-task) stop it and queue behind it; otherwise just start a new turn.
            interrupt(threadId, "Interrupted by a voice message").pipe(
              Effect.map((r) => r.status === "interrupt_requested"),
              Effect.catchTag("T3ToolError", (e) =>
                e.code === "thread_not_interruptible" ? Effect.succeed(false) : Effect.fail(e)),
              Effect.flatMap((wasBusy) => send({ threadId, message, mode: wasBusy ? "queue" : "auto" }))
            ))
        )
      }).pipe(Effect.mapError(toUnavailable), Effect.withSpan("t3.sendMessage", { attributes: { mode } })),

    waitForRun: ({ threadId, runId, timeoutMs }) =>
      Effect.gen(function*() {
        const deadline = (yield* Clock.currentTimeMillis) + timeoutMs
        while (true) {
          const remaining = deadline - (yield* Clock.currentTimeMillis)
          if (remaining <= 0) return { status: "running", timedOut: true }
          const out = yield* callTool("t3_thread_wait", {
            threadId,
            ...(runId ? { runId } : {}),
            timeoutMs: Math.max(1_000, Math.min(remaining, MAX_WAIT_SLICE_MS))
          }, ThreadWaitOut)
          if (!out.timedOut && !RUNNING_STATUSES.has(out.status)) return { status: out.status, timedOut: false }
        }
      }).pipe(Effect.mapError(toUnavailable)),

    interruptThread: (threadId, reason) =>
      interrupt(threadId, reason).pipe(
        Effect.map((r): T3InterruptOutcome => (r.status === "no_active_run" ? "not_running" : "interrupted")),
        Effect.catchTag("T3ToolError", (e) =>
          e.code === "thread_not_interruptible" ? Effect.succeed<T3InterruptOutcome>("not_running") : Effect.fail(e)),
        Effect.mapError(toUnavailable)
      ),

    answerQuestion: ({ answer, questionId, requestId, threadId }) =>
      Effect.gen(function*() {
        const read = yield* readRequest(threadId, requestId)
        const kept = yield* keptAnswers(threadId, requestId)
        // The question the user heard was answered meanwhile: nothing is filed under the next one.
        const current = currentQuestionOf(requestId, read.questions, kept)
        if (questionId !== undefined && current?.questionId !== questionId) {
          return { _tag: "NotCurrent", current } satisfies QuestionAnswerOutcome
        }
        // One spoken answer is for the one question the user heard: the first unanswered one.
        const applied = applyAnswer(requestId, read.questions, kept, answer)
        if (applied === null) {
          return yield* new T3ToolError({
            tool: "t3_pending_request",
            code: "no_matching_option",
            message: `"${answer.slice(0, 80)}" matches none of the options.`
          })
        }
        if (applied.next !== null) {
          yield* Ref.update(keptAnswersRef, (m) => new Map(m).set(threadId, { requestId, answers: applied.answers }))
          // The listing now shows (and speaks) the next question.
          yield* rememberPending(threadId, applied.next.pending)
          return { _tag: "Next", next: applied.next } satisfies QuestionAnswerOutcome
        }
        yield* callTool("t3_pending_request", { action: "respond", threadId, requestId, answers: applied.answers }, Ignored)
        yield* forgetPending(threadId, requestId)
        return { _tag: "Sent" } satisfies QuestionAnswerOutcome
      }).pipe(
        // Read, apply and keep in one step: two answers at once never both take the same question.
        answerLock.withPermits(1),
        Effect.mapError(toUnavailable)
      ),

    currentQuestion: ({ threadId, requestId }) =>
      Effect.gen(function*() {
        const read = yield* readRequest(threadId, requestId)
        return currentQuestionOf(read.requestId, read.questions, yield* keptAnswers(threadId, read.requestId))
      }).pipe(Effect.mapError(toUnavailable)),

    respondApproval: ({ threadId, requestId, decision }) =>
      Effect.gen(function*() {
        // The placeholder is never swapped for a cached id: the approval T3 has now may be a newer
        // one than the user heard. The caller says the current one again instead.
        const known = (yield* Ref.get(pendingRef)).byThread.get(threadId)
        if (requestId === UNKNOWN_REQUEST_ID) {
          return yield* new T3ToolError(
            known?.kind === "approval"
              ? {
                tool: "runtime-request.respond",
                code: "stale_request",
                message: "The approval waiting now is not the one that was announced; listen to it again."
              }
              : {
                tool: "runtime-request.respond",
                code: "unknown_request",
                message:
                  "This approval started before the gateway was watching, so its request id is unknown. Approve it in T3."
              }
          )
        }
        const id = requestId
        yield* dispatchApproval(threadId, id, decision)
        yield* forgetPending(threadId, id)
      }).pipe(Effect.mapError(toUnavailable)),

    milestones: Stream.fromPubSub(milestonePubSub)
  }
  return service
})

/** The live client with its platform services supplied by the caller (tests pass fakes). */
export const LiveT3ClientLayerWith = (
  options: LiveT3Options
): Layer.Layer<T3Client, GatewayUnavailable, HttpClient.HttpClient | FileSystem.FileSystem | Socket.WebSocketConstructor> =>
  Layer.effect(T3Client, makeLiveT3Client(options))

/**
 * Live T3 Code client using verified MCP Streamable HTTP (tools + SEP-3415 events/stream)
 * plus T3 WebSocket RPC (`/ws`) for permission approvals (`runtime-request.respond`).
 */
export const LiveT3ClientLayer = (options: LiveT3Options): Layer.Layer<T3Client, GatewayUnavailable> =>
  LiveT3ClientLayerWith(options).pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(BunFileSystem.layer),
    Layer.provide(Socket.layerWebSocketConstructorGlobal)
  )

// ---------------------------------------------------------------------------------------------
// Dry run
// ---------------------------------------------------------------------------------------------

/** The kinds of agent thread a dry run may still act on: throwaway smoke threads and the Host. */
export const DRY_RUN_ALLOWED_TITLE_PREFIXES = ["SWA smoke", "[SpeakWithAgents Host]"] as const
export const DRY_RUN_SMOKE_PREFIX = "SWA smoke"
/** Must equal HostRouter's HOST_THREAD_TITLE / HOST_PROJECT_TITLE (a test checks). */
export const DRY_RUN_HOST_THREAD_TITLE = "[SpeakWithAgents Host]"
export const DRY_RUN_HOST_PROJECT_TITLE = "SpeakWithAgents Host"

/** May a dry run act on a thread with this title? Smoke threads by prefix, the Host exactly. */
export const dryRunAllowsTitle = (title: string): boolean =>
  title.startsWith(DRY_RUN_SMOKE_PREFIX) || title === DRY_RUN_HOST_THREAD_TITLE

/**
 * Wraps a T3Client so it only acts on smoke-test threads (title starting "SWA smoke") and the
 * Host thread (exact title). Every other send / interrupt / answer / approval / launch / project
 * creation is logged and skipped. A thread whose title cannot be read is treated as real work.
 * Smoke threads it launches go into a new T3 Scratch folder (never a real project checkout) and
 * run in approval-required mode unless a mode is given. Turn on with `SWA_DRY_RUN_ACTIONS=1`.
 */
export const DryRunT3ClientLayerWith = (options: {
  /** Model for smoke threads launched without one (the gateway passes the Host's small model). */
  readonly smokeModel?: T3ModelSelection | undefined
} = {}) =>
  Layer.effect(
  T3Client,
  Effect.gen(function*() {
    const inner = yield* T3Client
    const allowed = (threadId: AgentId) =>
      inner.getThread(threadId).pipe(
        Effect.map((t) => ({ ok: dryRunAllowsTitle(t.title) && t.parentThreadId === null, title: t.title })),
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
      createProject: (args) =>
        args.title === DRY_RUN_HOST_PROJECT_TITLE
          ? inner.createProject(args)
          : Effect.logWarning(`[dry-run] would create project "${args.title}"; skipped`).pipe(
            Effect.andThen(Effect.fail(new GatewayUnavailable({ reason: "dry run: project creation skipped" })))
          ),
      launchThread: (args) => {
        if (args.title === DRY_RUN_HOST_THREAD_TITLE) {
          // The Host title is only honored in the Host project; anywhere else it is a lookalike.
          return inner.listProjects().pipe(
            Effect.flatMap((projects) =>
              projects.some((p) => p.projectId === args.projectId && p.name === DRY_RUN_HOST_PROJECT_TITLE)
                ? inner.launchThread(args)
                : Effect.logWarning(`[dry-run] would launch "${args.title}" outside the Host project; skipped`).pipe(
                  Effect.andThen(randomUuid),
                  Effect.map((id) => AgentId.make(`dry-run-${id.slice(0, 8)}`))
                )
            )
          )
        }
        if (args.title.startsWith(DRY_RUN_SMOKE_PREFIX)) {
          const modelSelection = args.modelSelection ?? options.smokeModel
          return inner.launchThread({
            ...args,
            ...(modelSelection ? { modelSelection } : {}),
            scratch: true,
            runtimeMode: args.runtimeMode ?? "approval-required"
          })
        }
        return Effect.logWarning(`[dry-run] would launch thread "${args.title}"; skipped`).pipe(
          Effect.andThen(randomUuid),
          Effect.map((id) => AgentId.make(`dry-run-${id.slice(0, 8)}`))
        )
      },
      sendMessage: (args) =>
        guard(args.threadId, `send (${args.mode}) "${args.message.slice(0, 80)}"`, inner.sendMessage(args), {
          runId: ""
        }),
      interruptThread: (threadId, reason) =>
        // Skipped in a dry run, reported like the other skipped actions (as if done).
        guard(threadId, `interrupt (${reason})`, inner.interruptThread(threadId, reason), "interrupted" as T3InterruptOutcome),
      answerQuestion: (args) =>
        guard(
          args.threadId,
          `answer ${args.requestId} with "${args.answer.slice(0, 80)}"`,
          inner.answerQuestion(args),
          { _tag: "Sent" } as QuestionAnswerOutcome
        ),
      respondApproval: (args) =>
        guard(args.threadId, `${args.decision} approval ${args.requestId}`, inner.respondApproval(args), undefined)
    }
  })
)

/** {@link DryRunT3ClientLayerWith} with no smoke model (smoke launches use the project's model). */
export const DryRunT3ClientLayer = DryRunT3ClientLayerWith()

// ---------------------------------------------------------------------------------------------
// Fake (demo mode and tests)
// ---------------------------------------------------------------------------------------------

const LIVE_FLAGS = { settled: false, archived: false, parentThreadId: null } as const

/**
 * Prompts that make the fake behave like a real agent would (used by the smoke scenarios, which
 * send the same prompts to real throwaway threads): a tool call that needs approval, an
 * AskUserQuestion, and a long task that keeps the thread busy until it is interrupted.
 */
export const FAKE_TRIGGERS = {
  approval: /\b(?:Write|Bash) tool\b/i,
  /** Checked before `question`: one request with two questions. */
  questions: /\bAskUserQuestion\b.*\btwo questions\b/i,
  question: /\bAskUserQuestion\b/i,
  busy: /\bnumbers 1 to \d{3,}\b/i
} as const

/** The two questions the fake asks for `FAKE_TRIGGERS.questions`: a choice, then a free answer. */
export const FAKE_TWO_QUESTIONS: ReadonlyArray<Question> = [
  { id: "q-color", header: "Color", question: "Do you prefer red or blue?", options: [{ label: "Red" }, { label: "Blue" }] },
  { id: "q-name", header: "Name", question: "What should the project be called?", options: [] }
]

/**
 * A demo approval, described the way a live one is: from the activity T3 would show for the tool
 * call the prompt asks for (a file write, or a shell command).
 */
export const fakeApproval = (requestId: string, prompt: string): PendingQuestion => {
  const write = /\bWrite tool\b/i.test(prompt)
  const path = prompt.match(/\bfile\s+([^\s,]+?)[.,]?(?:\s|$)/)?.[1] ?? "notes.txt"
  const runId = "run-fake"
  const items: ReadonlyArray<ActivityItem> = [
    {
      position: 0,
      itemId: "turn-item:provider:fake:native-item:toolu_fake",
      runId,
      type: write ? "file_change" : "command_execution",
      status: "running",
      title: null,
      text: write ? path : `$ ${prompt}`
    },
    {
      position: 1,
      itemId: approvalItemId(`runtime-request:provider:fake:native-request:toolu_fake:${requestId}`),
      runId,
      type: "approval_request",
      status: "waiting",
      title: null,
      text: write ? `${path}\nThe agent asked to edit ${path}, which is a sensitive file.` : prompt
    }
  ]
  const described = waitingApprovals(items)[0]!
  return new PendingQuestion({
    requestId,
    kind: "approval",
    summary: described.summary,
    options: ["Approve", "Decline"],
    ...(described.detail === null ? {} : { detail: described.detail })
  })
}

export const FakeT3ClientLayer = (
  environment: "personal" | "work" = "personal"
): Layer.Layer<T3Client> =>
  Layer.effect(
    T3Client,
    Effect.gen(function*() {
      const now0 = yield* Clock.currentTimeMillis
      const projectId0 = environment === "personal" ? "proj-personal" : "proj-work"
      const projectName0 = environment === "personal" ? "Personal" : "Work"
      const seedThreads: Array<T3ThreadSummary> =
        environment === "personal"
          ? [
              {
                threadId: AgentId.make("thread-heart"),
                latestRunId: "run-h-1",
                projectId: projectId0,
                projectName: projectName0,
                title: "Blog image pipeline",
                status: "done",
                pending: null,
                updatedAtMs: now0 - 120_000,
                ...LIVE_FLAGS
              },
              {
                threadId: AgentId.make("thread-bella"),
                projectId: projectId0,
                projectName: projectName0,
                title: "Recipe app onboarding",
                status: "working",
                pending: null,
                updatedAtMs: now0 - 60_000,
                ...LIVE_FLAGS
              },
              {
                threadId: AgentId.make("thread-puck"),
                latestRunId: "run-p-1",
                projectId: projectId0,
                projectName: projectName0,
                title: "Home dashboard tiles",
                status: "waiting",
                pending: new PendingQuestion({
                  requestId: "req-puck-1",
                  kind: "user_input",
                  summary: "Keep compact weather tile or expand weekly forecast?",
                  options: ["Compact", "Weekly forecast"]
                }),
                updatedAtMs: now0 - 15_000,
                ...LIVE_FLAGS
              }
            ]
          : [
              {
                threadId: AgentId.make("thread-michael"),
                projectId: projectId0,
                projectName: projectName0,
                title: "Billing webhook fix",
                status: "working",
                pending: null,
                updatedAtMs: now0 - 90_000,
                ...LIVE_FLAGS
              },
              {
                threadId: AgentId.make("thread-emma"),
                projectId: projectId0,
                projectName: projectName0,
                title: "SSO login redirect",
                status: "error",
                pending: null,
                updatedAtMs: now0 - 45_000,
                ...LIVE_FLAGS
              },
              {
                threadId: AgentId.make("thread-george"),
                latestRunId: "run-g-1",
                projectId: projectId0,
                projectName: projectName0,
                title: "Auth refactor",
                status: "waiting",
                pending: fakeApproval("req-george-1", "Use the Bash tool to run the session token migration on staging."),
                updatedAtMs: now0 - 10_000,
                ...LIVE_FLAGS
              }
            ]

      const threadsRef = yield* Ref.make<ReadonlyArray<T3ThreadSummary>>(seedThreads)
      const messagesRef = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<T3MessageItem>>>(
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
                createdAtMs: now0 - 20_000,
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
                createdAtMs: now0 - 120_000,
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
                createdAtMs: now0 - 15_000,
                runId: "run-p-1"
              }
            ]
          ]
        ])
      )
      /**
       * What T3's activity view would show before the seeded messages: the user's request and,
       * for a busy thread, what it is doing (its reasoning and a running tool call).
       */
      const activityItem = (
        type: string,
        text: string,
        status = "completed",
        title: string | null = null
      ): Omit<ActivityItem, "position"> => ({ itemId: `fake-${type}`, runId: "run-seed", type, status, title, text })
      const seedActivity: ReadonlyMap<string, ReadonlyArray<Omit<ActivityItem, "position">>> = new Map([
        ["thread-heart", [activityItem("user_message", "Make the blog image pipeline faster and generate thumbnails in the background.")]],
        ["thread-bella", [
          activityItem("user_message", "Build the onboarding flow for the recipe app: three screens and a skip button."),
          activityItem("reasoning", "I'm wiring the onboarding screens to the saved recipe preferences. Then I'll add the skip button.", "completed", "Thinking"),
          activityItem("command_execution", "$ bun test onboarding", "running")
        ]],
        ["thread-puck", [activityItem("user_message", "Redesign the home dashboard tiles so they all fit on one screen.")]],
        ["thread-michael", [
          activityItem("user_message", "Fix the billing webhook so duplicate payment events are ignored."),
          activityItem("reasoning", "I'm replaying last week's failed webhook events against the new duplicate check.", "completed", "Thinking"),
          activityItem("command_execution", "$ bun test billing", "running")
        ]],
        ["thread-emma", [
          activityItem("user_message", "Fix the SSO login redirect loop on Safari."),
          activityItem(
            "assistant_message",
            "The redirect still loops on Safari because the identity provider rejects the callback address. I need the staging client secret to go further."
          )
        ]],
        ["thread-george", [activityItem("user_message", "Refactor auth to use signed session tokens instead of random ones.")]]
      ])
      /** threadId -> the run that is still open (busy, or waiting on the user). */
      const activeRunRef = yield* Ref.make<ReadonlyMap<string, string>>(new Map())
      /** threadId -> an open request's questions and the answers given so far (like the live client keeps them). */
      const questionsRef = yield* Ref.make<
        ReadonlyMap<string, { readonly requestId: string; readonly questions: ReadonlyArray<Question>; readonly answers: QuestionAnswers }>
      >(new Map())
      /** The thread's open question request, as T3 would read it; null when it has none. */
      const openRequest = (threadId: AgentId, requestId: string) =>
        Effect.gen(function*() {
          const pending = (yield* findThread(threadId)).pending
          if (!pending || pending.kind !== "user_input" || pending.requestId !== requestId) return null
          const stored = (yield* Ref.get(questionsRef)).get(threadId)
          if (stored?.requestId === requestId) return stored
          const single: Question = { id: "q", question: pending.summary, options: pending.options.map((label) => ({ label })) }
          return { requestId, questions: [single], answers: {} }
        })
      /** Like the live client: answers are applied one at a time. */
      const answerLock = yield* Semaphore.make(1)
      const createdProjectsRef = yield* Ref.make<ReadonlyArray<T3ProjectSummary>>([])
      const pubsub = yield* PubSub.unbounded<T3MilestoneEvent>()
      const shortId = Effect.map(randomUuid, (id) => id.slice(0, 8))

      const findThread = (threadId: AgentId) =>
        Ref.get(threadsRef).pipe(
          Effect.flatMap((list) => {
            const found = list.find((t) => t.threadId === threadId)
            return found
              ? Effect.succeed(found)
              : Effect.fail(new GatewayUnavailable({ reason: `T3 thread_not_found: Unknown thread ${threadId}` }))
          })
        )
      const patchThread = (threadId: AgentId, patch: Partial<T3ThreadSummary>) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Ref.update(threadsRef, (list) =>
            list.map((t) => (t.threadId === threadId ? { ...t, ...patch, updatedAtMs: now } : t))
          ))
      const appendMessage = (threadId: AgentId, role: "user" | "assistant", text: string, runId: string | null) =>
        Effect.gen(function*() {
          const now = yield* Clock.currentTimeMillis
          const id = `${role === "user" ? "u" : "a"}-${yield* shortId}`
          yield* Ref.update(messagesRef, (map) =>
            new Map(map).set(threadId, [...(map.get(threadId) ?? []), { id, role, text, createdAtMs: now, runId }]))
        })
      const setActiveRun = (threadId: AgentId, runId: string | null) =>
        Ref.update(activeRunRef, (m) => {
          const next = new Map(m)
          if (runId === null) next.delete(threadId)
          else next.set(threadId, runId)
          return next
        })
      const settle = (threadId: AgentId, runId: string, outcome: string, reply: string | null) =>
        Effect.gen(function*() {
          if (reply !== null) yield* appendMessage(threadId, "assistant", reply, runId)
          yield* setActiveRun(threadId, null)
          yield* patchThread(threadId, {
            status: outcome === "completed" ? "done" : outcome === "failed" ? "error" : "idle",
            pending: null
          })
          yield* PubSub.publish(pubsub, { _tag: "RunSettled", threadId, runId, outcome })
        })
      /** Like T3: a voice message to a busy thread interrupts the open run first. */
      const interruptOpenRun = (threadId: AgentId) =>
        Effect.gen(function*() {
          const open = (yield* Ref.get(activeRunRef)).get(threadId)
          const thread = yield* findThread(threadId)
          if (open) {
            if (thread.pending) yield* PubSub.publish(pubsub, { _tag: "InputResolved", threadId, requestId: thread.pending.requestId })
            yield* settle(threadId, open, "interrupted", null)
            return "interrupted" as T3InterruptOutcome
          } else if (thread.status === "working") {
            yield* patchThread(threadId, { status: "idle" })
            return "interrupted" as T3InterruptOutcome
          }
          return "not_running" as T3InterruptOutcome
        })
      /** Runs one turn: the trigger prompts open an approval, a question, or a long task. */
      const startTurn = (threadId: AgentId, message: string, runId: string) =>
        Effect.gen(function*() {
          yield* patchThread(threadId, { latestRunId: runId })
          if (FAKE_TRIGGERS.approval.test(message)) {
            const requestId = `req-${yield* shortId}`
            yield* setActiveRun(threadId, runId)
            yield* patchThread(threadId, {
              status: "waiting",
              pending: fakeApproval(requestId, message)
            })
            yield* PubSub.publish(pubsub, { _tag: "NeedsInput", threadId, requestId, kind: "approval" })
          } else if (FAKE_TRIGGERS.questions.test(message)) {
            const requestId = `req-${yield* shortId}`
            yield* setActiveRun(threadId, runId)
            yield* Ref.update(questionsRef, (m) =>
              new Map(m).set(threadId, { requestId, questions: FAKE_TWO_QUESTIONS, answers: {} }))
            yield* patchThread(threadId, {
              status: "waiting",
              pending: currentQuestionOf(requestId, FAKE_TWO_QUESTIONS)!.pending
            })
            yield* PubSub.publish(pubsub, { _tag: "NeedsInput", threadId, requestId, kind: "user_input" })
          } else if (FAKE_TRIGGERS.question.test(message)) {
            const requestId = `req-${yield* shortId}`
            yield* setActiveRun(threadId, runId)
            yield* patchThread(threadId, {
              status: "waiting",
              pending: new PendingQuestion({
                requestId,
                kind: "user_input",
                summary: "Do you prefer red or blue?",
                options: ["Red", "Blue"]
              })
            })
            yield* PubSub.publish(pubsub, { _tag: "NeedsInput", threadId, requestId, kind: "user_input" })
          } else if (FAKE_TRIGGERS.busy.test(message)) {
            yield* setActiveRun(threadId, runId)
            yield* patchThread(threadId, { status: "working", pending: null })
          } else {
            yield* settle(
              threadId,
              runId,
              "completed",
              `Got it — I'll handle "${message.slice(0, 80)}" right away and ping you when it settles.`
            )
          }
        })
      const resolvePendingRun = (threadId: AgentId, requestId: string, reply: string) =>
        Effect.gen(function*() {
          const thread = yield* findThread(threadId)
          if (!thread.pending || thread.pending.requestId !== requestId) {
            return yield* new GatewayUnavailable({
              reason: `T3 invalid_request: no pending request ${requestId} on ${threadId}`
            })
          }
          yield* patchThread(threadId, { status: "working", pending: null })
          yield* PubSub.publish(pubsub, { _tag: "InputResolved", threadId, requestId })
          const open = (yield* Ref.get(activeRunRef)).get(threadId)
          if (open) yield* settle(threadId, open, "completed", reply)
        })

      const service: T3Client["Service"] = {
        listProjects: () =>
          Ref.get(createdProjectsRef).pipe(
            Effect.map((created) => [{ projectId: projectId0, name: projectName0, path: "/workspace/demo" }, ...created])
          ),

        createProject: ({ title, workspaceRoot }) =>
          Effect.gen(function*() {
            const projectId = `proj-${title.toLowerCase().replace(/\W+/g, "-")}`
            yield* Ref.update(createdProjectsRef, (list) =>
              list.some((p) => p.projectId === projectId) ? list : [...list, { projectId, name: title, path: workspaceRoot }])
            return projectId
          }),

        listThreads: () => Ref.get(threadsRef),

        getThread: findThread,

        waitForRun: () => Effect.succeed({ status: "completed", timedOut: false }),

        readThreadMessages: (threadId, limit = 12) =>
          Ref.get(messagesRef).pipe(Effect.map((m) => (m.get(threadId) ?? []).slice(-limit))),

        readThreadActivity: (threadId, opts) =>
          Effect.gen(function*() {
            yield* findThread(threadId)
            const messages = (yield* Ref.get(messagesRef)).get(threadId) ?? []
            const items = [
              ...(seedActivity.get(threadId) ?? []),
              ...messages.map((m) => ({
                itemId: m.id,
                runId: m.runId,
                type: m.role === "user" ? "user_message" : "assistant_message",
                status: "completed",
                title: null,
                text: m.text
              }))
            ].map((item, position): ActivityItem => ({ ...item, position }))
            return items.slice(-(opts?.limit ?? 30))
          }),

        launchThread: ({ projectId, title, message, scratch }) =>
          Effect.gen(function*() {
            const id = AgentId.make(`thread-${yield* shortId}`)
            const now = yield* Clock.currentTimeMillis
            yield* Ref.update(threadsRef, (list) => [
              {
                threadId: id,
                projectId: scratch ? "proj-scratch" : projectId,
                projectName: scratch ? "Scratch" : projectName0,
                title,
                status: "working" as const,
                pending: null,
                updatedAtMs: now,
                ...LIVE_FLAGS
              },
              ...list
            ])
            const runId = `run-${yield* shortId}`
            yield* appendMessage(id, "user", message, runId)
            yield* startTurn(id, message, runId)
            return id
          }),

        sendMessage: ({ threadId, message, mode }) =>
          Effect.gen(function*() {
            yield* findThread(threadId)
            if (mode === "restart") yield* interruptOpenRun(threadId)
            const runId = `run-${yield* shortId}`
            yield* appendMessage(threadId, "user", message, runId)
            yield* startTurn(threadId, message, runId)
            return { runId }
          }),

        interruptThread: (threadId) => Effect.flatMap(findThread(threadId), () => interruptOpenRun(threadId)),


        answerQuestion: ({ answer, questionId, requestId, threadId }) =>
          Effect.gen(function*() {
            const open = yield* openRequest(threadId, requestId)
            // Not an open question (answered elsewhere, replaced, or an approval): T3 refuses it.
            if (open === null) {
              return yield* new GatewayUnavailable({
                reason: `T3 invalid_request: no pending question ${requestId} on ${threadId}`
              })
            }
            const current = currentQuestionOf(requestId, open.questions, open.answers)
            if (questionId !== undefined && current?.questionId !== questionId) {
              return { _tag: "NotCurrent", current } satisfies QuestionAnswerOutcome
            }
            // Like the live client: one answer for the first unanswered question, never a guess.
            const applied = applyAnswer(requestId, open.questions, open.answers, answer)
            if (applied === null) {
              return yield* new GatewayUnavailable({ reason: `T3 t3_pending_request failed (no_matching_option): "${answer}"` })
            }
            if (applied.next !== null) {
              yield* Ref.update(questionsRef, (m) =>
                new Map(m).set(threadId, { requestId, questions: open.questions, answers: applied.answers }))
              yield* patchThread(threadId, { pending: applied.next.pending })
              return { _tag: "Next", next: applied.next } satisfies QuestionAnswerOutcome
            }
            yield* Ref.update(questionsRef, (m) => {
              const next = new Map(m)
              next.delete(threadId)
              return next
            })
            const chosen = Object.values(applied.answers).map((v) => String(v).slice(0, 60)).join(" and ")
            yield* resolvePendingRun(threadId, requestId, `You chose ${chosen}.`)
            return { _tag: "Sent" } satisfies QuestionAnswerOutcome
          }).pipe(answerLock.withPermits(1)),

        currentQuestion: ({ threadId, requestId }) =>
          Effect.map(
            openRequest(threadId, requestId),
            (open) => (open ? currentQuestionOf(requestId, open.questions, open.answers) : null)
          ),

        respondApproval: ({ threadId, requestId, decision }) =>
          resolvePendingRun(
            threadId,
            requestId,
            decision === "accept" ? "Done. The file is written." : "Okay, I won't do that."
          ),

        milestones: Stream.fromPubSub(pubsub)
      }
      return service
    })
  )
