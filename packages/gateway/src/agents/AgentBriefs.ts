import { Clock, Context, Effect, Fiber, Layer, Option, Ref, Semaphore } from "effect"
import { speakableClause } from "../t3/HostRouter.ts"
import { type ActivityItem, T3Client, type T3MessageItem, type T3ThreadSummary } from "../t3/T3Client.ts"

/**
 * What an agent is up to, in words the orchestrator can say: what the user asked it for and
 * what it is doing right now (or last did). Both are short speakable clauses, never code,
 * paths or ids; either may be absent when T3 has nothing to go on.
 */
export interface AgentBrief {
  /** What the user last asked this agent for ("fix the login redirect"). */
  readonly task?: string | undefined
  /** What it is doing now, or last did ("running the test suite", "finished and opened a PR"). */
  readonly activity?: string | undefined
}

export const EMPTY_BRIEF: AgentBrief = {}

/** A brief clause is at most this many words. */
export const BRIEF_MAX_WORDS = 14
/** Threads read at once. */
export const BRIEF_CONCURRENCY = 6
/**
 * How long one listing waits, in all, for the reads it started itself before going without
 * them. A read already running for an earlier listing is never waited for.
 */
export const BRIEF_WAIT_MS = 300
/** A read that takes longer than this is given up (a hung T3 read must not stay in flight). */
export const BRIEF_READ_TIMEOUT_MS = 10_000
/** A read that failed or was given up is not tried again for this long. */
export const BRIEF_RETRY_MS = 30_000
/** Activity items read per thread: enough to reach the user's request in most turns. */
const ACTIVITY_LIMIT = 30
const ACTIVITY_CHARS = 600
/** Briefs kept in memory (one per thread seen recently). */
const CACHE_MAX = 300

/** Politeness and lead-ins that are not the request itself. */
const REQUEST_LEAD_IN =
  /^(?:(?:hey|hi|ok|okay|so|please|now|alright)[,\s]+)*(?:(?:can|could|would|will) you(?: please)?\s+|i(?:'d| would) like you to\s+|i want you to\s+|i need you to\s+|let's\s+)?(?:please\s+)?/i

/** What the user asked for, from their message: its first sentence as one short clause. */
export const taskFromMessage = (text: string): string | undefined =>
  speakableClause(text.trim().replace(REQUEST_LEAD_IN, ""), BRIEF_MAX_WORDS)

/** "I'm checking the redirect. Then..." -> "checking the redirect": a first-person progress line. */
const progressClause = (text: string): string | undefined => {
  const clause = speakableClause(text, BRIEF_MAX_WORDS + 2)
  const m = clause?.match(/^(?:(?:now|ok|okay|so|next),?\s+)?(?:i'm|i am|i'll be|i will be|now i'm|currently)\s+(?:now\s+)?([a-z]+ing\b.*)$/i)
  return m ? speakableClause(m[1]!, BRIEF_MAX_WORDS) : undefined
}

/** A dynamic tool's name, from the JSON its activity text starts with. */
const dynamicToolName = (text: string | null) => text?.match(/^\s*\{\s*"toolName"\s*:\s*"([^"\\]{1,80})"/)?.[1]?.toLowerCase()

/** What a shell command is doing, by kind; the command itself is never said. */
const commandActivity = (text: string | null): string => {
  const cmd = (text ?? "").split("\n")[0]!.replace(/^\s*\$\s*/, "").toLowerCase()
  if (/\b(?:test|tests|vitest|jest|pytest|mocha|playwright)\b/.test(cmd)) return "running the tests"
  if (/\b(?:tsc|typecheck|type-check|tsgo)\b/.test(cmd)) return "checking the types"
  if (/\b(?:lint|eslint|oxlint|biome|clippy)\b/.test(cmd)) return "running the linter"
  if (/\b(?:build|compile|bundle)\b/.test(cmd)) return "building the project"
  if (/\b(?:install|add)\b/.test(cmd) && /\b(?:npm|bun|pnpm|yarn|pip|cargo|brew)\b/.test(cmd)) return "installing packages"
  if (/^gh\b|\bgh pr\b/.test(cmd)) return "working on the pull request"
  if (/^git\b|\bgit\s/.test(cmd)) return "working with git"
  if (/^(?:rg|grep|find|ls|cat|sed -n|head|tail|tree|wc)\b/.test(cmd)) return "reading through the code"
  return "running a command"
}

/** A tool call in progress, as an "-ing" clause. */
const toolActivity = (item: ActivityItem, runningSubagents: number): string | undefined => {
  switch (item.type) {
    case "command_execution":
      return commandActivity(item.text)
    case "file_change":
      return "editing files"
    case "web_search":
      return "searching the web"
    case "file_search":
      return "reading through the code"
    case "subagent":
    case "collab_agent_tool_call":
      return runningSubagents > 1 ? `waiting on ${runningSubagents} helper agents` : "waiting on a helper agent"
    case "dynamic_tool": {
      const name = dynamicToolName(item.text) ?? ""
      if (/^(?:read|glob|grep|ls)$/.test(name)) return "reading through the code"
      if (/^(?:write|edit|multiedit|notebookedit)$/.test(name)) return "editing files"
      if (name === "bash") return "running a command"
      if (/^(?:task|agent)$/.test(name)) return "running a helper agent"
      if (/^web/.test(name)) return "searching the web"
      return "using a tool"
    }
    default:
      return undefined
  }
}

const TEXT_TYPES = new Set(["assistant_message", "reasoning"])

/**
 * The brief from what T3 shows of the thread. `task`: the latest user message. `activity`: for a
 * working agent, the newest "I'm ...ing" line it wrote this turn, else the tool call it is in,
 * else its latest message; for any other agent, the first sentence of its latest reply.
 * `messages` fills in what the activity view did not reach.
 */
export const briefFromActivity = (
  status: T3ThreadSummary["status"],
  items: ReadonlyArray<ActivityItem>,
  messages: ReadonlyArray<T3MessageItem> = []
): AgentBrief => {
  const sorted = [...items].sort((a, b) => a.position - b.position)
  const lastUserAt = sorted.findLastIndex((i) => i.type === "user_message")
  const userText = lastUserAt >= 0 ? sorted[lastUserAt]!.text : messages.findLast((m) => m.role === "user")?.text
  const task = userText ? taskFromMessage(userText) : undefined
  const latestReply = sorted.findLast((i) => i.type === "assistant_message" && i.text)?.text ??
    messages.findLast((m) => m.role === "assistant")?.text
  const replyGist = latestReply ? speakableClause(latestReply, BRIEF_MAX_WORDS) : undefined

  let activity: string | undefined
  if (status === "working") {
    const turn = sorted.slice(lastUserAt + 1)
    const recentText = turn.slice(-6).filter((i) => TEXT_TYPES.has(i.type) && i.text).reverse()
    for (const item of recentText) {
      activity = progressClause(item.text!)
      if (activity) break
    }
    if (!activity) {
      const runningSubagents = turn.filter((i) => (i.type === "subagent" || i.type === "collab_agent_tool_call") && i.status === "running").length
      const tool = turn.findLast((i) => toolActivity(i, runningSubagents) !== undefined)
      if (tool) activity = toolActivity(tool, runningSubagents)
    }
    activity ??= turn.length > 0 ? replyGistOf(turn) : undefined
  } else {
    activity = replyGist
  }
  return { ...(task ? { task } : {}), ...(activity ? { activity } : {}) }
}

const replyGistOf = (turn: ReadonlyArray<ActivityItem>) => {
  const text = turn.findLast((i) => i.type === "assistant_message" && i.text)?.text
  return text ? speakableClause(text, BRIEF_MAX_WORDS) : undefined
}

/**
 * Briefs for the listed agents, read from T3 and cached per thread until the thread changes.
 * Never fails and never delays a listing for long: a thread whose brief cannot be read (or is
 * slow) gets an empty one.
 */
export class AgentBriefs extends Context.Service<AgentBriefs, {
  readonly forThreads: (
    threads: ReadonlyArray<T3ThreadSummary>
  ) => Effect.Effect<ReadonlyMap<string, AgentBrief>>
}>()("swa/AgentBriefs") {}

/** No briefs at all: for tests and until the live layer is wired. */
export const AgentBriefsNone: Layer.Layer<AgentBriefs> = Layer.succeed(AgentBriefs, {
  forThreads: () => Effect.succeed(new Map())
})

interface Cached {
  readonly updatedAtMs: number
  readonly brief: AgentBrief
}

/**
 * Briefs read from T3's activity view (and its messages when the activity does not reach the
 * user's request), at most `BRIEF_CONCURRENCY` threads at a time. A brief is read once per
 * thread change (`updatedAtMs`). A listing waits at most `BRIEF_WAIT_MS` for the reads it
 * started; a slower read keeps running in the background and a later listing gets it. Meanwhile
 * (and while a read from an earlier listing is in flight) the thread's previous brief is used,
 * or none. A failed read is not retried for `BRIEF_RETRY_MS`.
 */
export const AgentBriefsLive: Layer.Layer<AgentBriefs, never, T3Client> = Layer.effect(
  AgentBriefs,
  Effect.gen(function*() {
    const t3 = yield* T3Client
    const scope = yield* Effect.scope
    const cache = yield* Ref.make<ReadonlyMap<string, Cached>>(new Map())
    /** Reads running now, by thread. */
    const inFlight = new Map<string, { readonly updatedAtMs: number; readonly fiber: Fiber.Fiber<AgentBrief | undefined> }>()
    /** When a thread's read last failed, for the thread version it was reading. */
    const failedAt = new Map<string, { readonly updatedAtMs: number; readonly atMs: number }>()
    const permits = yield* Semaphore.make(BRIEF_CONCURRENCY)

    const remember = (thread: T3ThreadSummary, brief: AgentBrief) =>
      Ref.update(cache, (m) => {
        const next = new Map(m)
        next.delete(thread.threadId)
        next.set(thread.threadId, { updatedAtMs: thread.updatedAtMs, brief })
        // Oldest entries out first (a Map keeps insertion order).
        for (const key of next.keys()) {
          if (next.size <= CACHE_MAX) break
          next.delete(key)
        }
        return next
      })

    /** One thread's brief from T3; undefined when the read failed or took too long. */
    const read = (thread: T3ThreadSummary): Effect.Effect<AgentBrief | undefined> =>
      Effect.gen(function*() {
        const items = yield* t3.readThreadActivity(thread.threadId, { limit: ACTIVITY_LIMIT, maxChars: ACTIVITY_CHARS })
        const reachesRequest = items.some((i) => i.type === "user_message")
        const hasReply = items.some((i) => i.type === "assistant_message")
        const messages = reachesRequest && hasReply ? [] : yield* t3.readThreadMessages(thread.threadId, 6)
        return briefFromActivity(thread.status, items, messages)
      }).pipe(
        permits.withPermits(1),
        Effect.timeoutOption(BRIEF_READ_TIMEOUT_MS),
        Effect.map(Option.getOrUndefined),
        Effect.catch((e) => Effect.logDebug(`[briefs] no brief for ${thread.threadId}: ${e.reason}`).pipe(Effect.as(undefined))),
        Effect.tap((brief) =>
          Effect.gen(function*() {
            if (brief) {
              failedAt.delete(thread.threadId)
              return yield* remember(thread, brief)
            }
            failedAt.set(thread.threadId, { updatedAtMs: thread.updatedAtMs, atMs: yield* Clock.currentTimeMillis })
          })),
        Effect.ensuring(Effect.sync(() => {
          if (inFlight.get(thread.threadId)?.updatedAtMs === thread.updatedAtMs) inFlight.delete(thread.threadId)
        }))
      )

    return {
      forThreads: (threads) =>
        Effect.gen(function*() {
          const nowMs = yield* Clock.currentTimeMillis
          const known = yield* Ref.get(cache)
          const started: Array<readonly [string, Fiber.Fiber<AgentBrief | undefined>]> = []
          for (const thread of threads) {
            const cached = known.get(thread.threadId)
            if (cached && cached.updatedAtMs === thread.updatedAtMs) continue
            const running = inFlight.get(thread.threadId)
            if (running && running.updatedAtMs === thread.updatedAtMs) continue
            const failed = failedAt.get(thread.threadId)
            if (failed && failed.updatedAtMs === thread.updatedAtMs && nowMs - failed.atMs < BRIEF_RETRY_MS) continue
            const fiber = yield* Effect.forkIn(read(thread), scope)
            inFlight.set(thread.threadId, { updatedAtMs: thread.updatedAtMs, fiber })
            started.push([thread.threadId, fiber])
          }
          // One short wait, shared by every read this listing started.
          if (started.length > 0) {
            yield* Effect.forEach(started, ([, fiber]) => Effect.asVoid(Fiber.await(fiber)), {
              concurrency: "unbounded",
              discard: true
            }).pipe(Effect.timeoutOption(BRIEF_WAIT_MS))
          }
          const latest = yield* Ref.get(cache)
          const out = new Map<string, AgentBrief>()
          for (const thread of threads) {
            // The newest brief read for this thread, even from before its latest change.
            const brief = latest.get(thread.threadId)?.brief
            if (brief && (brief.task || brief.activity)) out.set(thread.threadId, brief)
          }
          return out as ReadonlyMap<string, AgentBrief>
        })
    }
  })
)
