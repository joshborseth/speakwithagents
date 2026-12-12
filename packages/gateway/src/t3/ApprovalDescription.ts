/**
 * Short, safe descriptions of the tool calls an agent asks permission for.
 *
 * T3 keeps each approval as an `approval_request` item in the thread's activity
 * (`t3_thread_read` with `view: "activity"`); `t3_pending_request` does not list approvals. The
 * item's text is the provider's prompt and reason (for a shell command, the whole command), and
 * the tool call it gates is an earlier item of the same run (`command_execution`, `file_change`,
 * `dynamic_tool`, ...). The kind of action comes from that tool item's type, never from the text.
 *
 * Everything here is written by the agent's tool call, so it is untrusted:
 * - the summary is built from a fixed phrase per kind of action plus, at most, one folder name
 *   that passes a strict character check, so nothing the agent wrote is spoken except that name;
 * - the raw request is kept only as `detail`, shown in the transcript and never spoken;
 * - nothing here is ever parsed as a command: only the user's own words act.
 */
import { NotSpokenAttachment, type PendingQuestion } from "@swa/protocol"

/** One item of `t3_thread_read` with `view: "activity"`. */
export interface ActivityItem {
  readonly position: number
  readonly itemId: string
  readonly runId: string | null
  readonly type: string
  readonly status: string
  readonly title: string | null
  readonly text: string | null
}

export interface DescribedApproval {
  /** T3's runtime request id, as `runtime-request.respond` takes it. */
  readonly requestId: string
  /** "Wants to write a file in the .claude folder": safe to show and to speak. */
  readonly summary: string
  /** The raw request (prompt and reason), cleaned and capped: shown, never spoken. */
  readonly detail: string | null
}

/** T3 derives an approval item's id from its request id (`IdAllocator.approvalTurnItem`). */
const APPROVAL_ITEM_PREFIX = "turn-item:runtime-request:"

/** Every summary starts with this, so the spoken line reads "George wants to ...". */
const WANTS = "Wants "

/** Said when the request's tool call cannot be found. */
export const GENERIC_APPROVAL_SUMMARY = "Wants your approval to continue"

const DETAIL_MAX_CHARS = 600
const TOOL_ITEM_TYPES = new Set(["command_execution", "file_change", "dynamic_tool", "web_search", "file_search"])
const FINISHED_STATUSES = new Set(["completed", "failed", "declined", "cancelled", "interrupted"])

/** The request id behind an approval item's id, or `null` for any other item. */
export const approvalRequestId = (itemId: string): string | null => {
  if (!itemId.startsWith(APPROVAL_ITEM_PREFIX)) return null
  try {
    const id = decodeURIComponent(itemId.slice(APPROVAL_ITEM_PREFIX.length))
    return id.length > 0 ? id : null
  } catch {
    return null
  }
}

/** The approval item's own id for a request id (the inverse of `approvalRequestId`). */
export const approvalItemId = (requestId: string): string => `${APPROVAL_ITEM_PREFIX}${encodeURIComponent(requestId)}`

/**
 * A folder name safe to say: letters and digits, optionally a leading dot and inner hyphens, at
 * most 24 characters. No underscores, inner dots, camelCase humps or long hex runs, which the
 * speech sanitizer would treat as code or ids and drop.
 */
const isSpeakableFolder = (name: string) =>
  name.length <= 24 &&
  /^\.?[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(name) &&
  !/[a-z][A-Z]/.test(name) &&
  !/(?=[0-9a-f-]*\d)[0-9a-f]{7,}/i.test(name)

/** " in the .claude folder" for a path whose parent folder is safe to say, else "". */
export const folderPhrase = (path: string | null | undefined): string => {
  const segments = (path ?? "").trim().split(/[\\/]+/).filter((s) => s.length > 0)
  if (segments.length < 2) return ""
  const parent = segments[segments.length - 2]!
  return isSpeakableFolder(parent) ? ` in the ${parent} folder` : ""
}

const firstLine = (text: string | null | undefined): string | null => {
  const line = text?.split("\n")[0]?.trim()
  return line ? line : null
}

/** A dynamic tool item's text is JSON that starts with its tool name (it may be cut off). */
const dynamicToolName = (text: string | null): string | null =>
  text?.match(/^\s*\{\s*"toolName"\s*:\s*"([^"\\]{1,120})"/)?.[1] ?? null

const DYNAMIC_TOOL_ACTIONS: Readonly<Record<string, string>> = {
  read: "read a file",
  glob: "search your files",
  grep: "search your files",
  ls: "list your files",
  write: "write a file",
  edit: "write a file",
  multiedit: "write a file",
  notebookedit: "write a file",
  bash: "run a shell command",
  task: "start a sub-agent",
  agent: "start a sub-agent",
  webfetch: "use the web",
  websearch: "use the web"
}

/** What a dynamic tool does, from its name alone; a name is said only when it is a plain word. */
const dynamicToolAction = (name: string | null): string => {
  if (name === null) return "use a tool"
  const known = DYNAMIC_TOOL_ACTIONS[name.toLowerCase()]
  if (known) return known
  const mcp = name.match(/^mcp__(.+?)__.+$/)
  if (mcp) {
    const server = mcp[1]!.replace(/[-_]+/g, " ").trim()
    return /^[A-Za-z][A-Za-z0-9 ]{0,23}$/.test(server) && !/[a-z][A-Z]/.test(server)
      ? `use a tool from ${server}`
      : "use a tool from a connected server"
  }
  return /^[A-Z][a-z]{1,19}$/.test(name) ? `use the ${name} tool` : "use a tool"
}

/** The action a tool item asks to take, as a phrase after "wants to". */
export const toolAction = (tool: ActivityItem | null, approvalText: string | null): string | null => {
  switch (tool?.type) {
    case "command_execution":
      return "run a shell command"
    case "file_change":
      return `write a file${folderPhrase(firstLine(tool.text) ?? firstLine(approvalText))}`
    case "web_search":
      return "use the web"
    case "file_search":
      return "search your files"
    case "dynamic_tool":
      return dynamicToolAction(dynamicToolName(tool.text))
    default:
      return null
  }
}

/** "Wants to <action>", or the generic summary when the action is unknown. */
export const approvalSummary = (action: string | null): string =>
  action === null ? GENERIC_APPROVAL_SUMMARY : `${WANTS}to ${action}`

/** Raw request text for display: control characters out, whitespace tidied, capped. */
export const approvalDetail = (text: string | null | undefined): string | null => {
  const cleaned = (text ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/[^\S\n]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
  if (cleaned.length === 0) return null
  return cleaned.length <= DETAIL_MAX_CHARS ? cleaned : `${cleaned.slice(0, DETAIL_MAX_CHARS - 1)}…`
}

/**
 * The tool call an approval gates: the item whose provider id appears in the request id (Claude
 * names the tool use in both), else the nearest earlier unfinished tool item of the same run.
 */
const toolItemFor = (approval: ActivityItem, requestId: string, items: ReadonlyArray<ActivityItem>) => {
  const earlier = items
    .filter((i) => i.position < approval.position && TOOL_ITEM_TYPES.has(i.type))
    .filter((i) => approval.runId === null || i.runId === approval.runId)
    .sort((a, b) => b.position - a.position)
  const byNativeId = earlier.find((i) => {
    const last = i.itemId.split(":").at(-1)
    if (!last) return false
    let nativeId: string
    try {
      nativeId = decodeURIComponent(last)
    } catch {
      return false
    }
    return nativeId.length >= 6 && (requestId.includes(`:${nativeId}:`) || requestId.endsWith(`:${nativeId}`))
  })
  return byNativeId ?? earlier.find((i) => !FINISHED_STATUSES.has(i.status)) ?? null
}

/** Every approval still waiting in a thread's activity, described, oldest first. */
export const waitingApprovals = (items: ReadonlyArray<ActivityItem>): ReadonlyArray<DescribedApproval> =>
  items
    .filter((i) => i.type === "approval_request" && i.status === "waiting")
    .sort((a, b) => a.position - b.position)
    .flatMap((approval) => {
      const requestId = approvalRequestId(approval.itemId)
      if (requestId === null) return []
      const tool = toolItemFor(approval, requestId, items)
      return [{
        requestId,
        summary: approvalSummary(toolAction(tool, approval.text)),
        detail: approvalDetail(approval.text)
      }]
    })

/** Is this an approval described by this module (rather than the placeholder or a demo text)? */
const isDescribed = (summary: string) => summary.startsWith(WANTS)

/**
 * The spoken line for an approval: "George wants to write a file in the dot claude folder." for a
 * described approval (a leading dot is said, so the voice does not swallow it), "George needs
 * your approval: <summary>" for any other summary.
 */
export const approvalSentence = (name: string, summary: string): string => {
  if (!isDescribed(summary)) return `${name} needs your approval: ${summary}`
  const spoken = summary.replace(/[.?!]+$/, "").replace(/ the \.([A-Za-z0-9][A-Za-z0-9-]*) folder\b/, " the dot $1 folder")
  return `${name} ${spoken.charAt(0).toLowerCase()}${spoken.slice(1)}.`
}

/** The raw request, as a transcript attachment that is never spoken. */
export const pendingDetailAttachment = (pending: PendingQuestion | null): NotSpokenAttachment | null =>
  pending?.kind === "approval" && pending.detail
    ? new NotSpokenAttachment({ kind: "code", label: "approval request", body: pending.detail })
    : null
