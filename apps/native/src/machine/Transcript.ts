import type { TranscriptItem } from "@swa/protocol"

/** The transcript keeps this many lines, newest last. */
export const MAX_TRANSCRIPT = 300

/** Two lines with the same speaker and words this close in time are the same utterance. */
const SAME_LINE_WINDOW_MS = 120_000

const normalize = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ")

/** Ids of lines that came from the event log start with this. */
export const HISTORY_ID_PREFIX = "log:"

/** The id without the event-log prefix: a logged utterance keeps its live `utteranceId`. */
const baseId = (id: string) => (id.startsWith(HISTORY_ID_PREFIX) ? id.slice(HISTORY_ID_PREFIX.length) : id)

const sameId = (a: TranscriptItem, b: TranscriptItem) => baseId(a.id) === baseId(b.id)

/**
 * The same utterance seen twice: once live, once from the event log (or
 * from the other device). The id matches when the gateway reuses the
 * utterance id; otherwise speaker, words and time decide.
 */
export const isSameLine = (a: TranscriptItem, b: TranscriptItem): boolean =>
  sameId(a, b) ||
  (a.speaker === b.speaker &&
    (a.agentId === null || b.agentId === null || a.agentId === b.agentId) &&
    Math.abs(a.timestampMs - b.timestampMs) <= SAME_LINE_WINDOW_MS &&
    normalize(a.text) === normalize(b.text))

const cap = (lines: ReadonlyArray<TranscriptItem>) =>
  lines.length > MAX_TRANSCRIPT ? lines.slice(lines.length - MAX_TRANSCRIPT) : lines

const fromHistory = (line: TranscriptItem) => line.id.startsWith(HISTORY_ID_PREFIX)

/**
 * Appends a live line unless the event log already delivered it. Only event
 * log lines are compared by words, so saying "yes" twice shows twice.
 */
export const appendLine = (
  current: ReadonlyArray<TranscriptItem>,
  item: TranscriptItem
): ReadonlyArray<TranscriptItem> =>
  current.some((line) => sameId(line, item) || (fromHistory(line) && isSameLine(line, item)))
    ? current
    : cap([...current, item])

/**
 * Adds event-log lines that aren't already shown, keeping the line already
 * there (it has the live attachments and colors), ordered by time.
 */
export const mergeHistory = (
  current: ReadonlyArray<TranscriptItem>,
  incoming: ReadonlyArray<TranscriptItem>
): ReadonlyArray<TranscriptItem> => {
  const added: Array<TranscriptItem> = []
  for (const item of incoming) {
    const shown = current.some((line) => sameId(line, item) || (!fromHistory(line) && isSameLine(line, item)))
    if (shown || added.some((line) => sameId(line, item))) continue
    added.push(item)
  }
  if (added.length === 0) return current
  // A stable sort keeps lines with equal timestamps in arrival order.
  return cap([...current, ...added].sort((a, b) => a.timestampMs - b.timestampMs))
}
