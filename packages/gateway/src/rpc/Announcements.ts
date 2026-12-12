import type { Presence } from "@swa/protocol"

/**
 * The pure rules behind agents speaking up on their own: whose presence counts, what may be
 * said in each presence, when the floor is free, in what order held updates go out, and the
 * orchestrator's catch-up sentence when several are waiting at once. `GatewayHub` wires these to
 * its state; everything here is plain data in, plain data out.
 */

export type AnnouncementKind = "run_settled" | "needs_input"

const RANK: Record<Presence, number> = { muted: 0, focus: 1, live: 2 }

/** The most present of several clients (`live` > `focus` > `muted`); none at all is `muted`. */
export const mostPresent = (presences: Iterable<Presence>): Presence => {
  let best: Presence = "muted"
  for (const p of presences) if (RANK[p] > RANK[best]) best = p
  return best
}

/**
 * The gateway-wide presence: the most present subscribed client. A subscribed client that has
 * not said how present it is counts as `muted`: it may be a muted app that has just reconnected
 * and not yet sent `SetPresence`, or an old push-to-talk app that is never spoken to unasked.
 * Only a client saying `live` or `focus` lets updates be spoken (and starts the catch-up on
 * what was held). With no subscribed client there is nobody to speak to: `muted`. `extra` are
 * presences that count only while someone is subscribed (an old app's `OpenMic` without a
 * client id).
 */
export const effectivePresence = (
  subscribed: Iterable<string>,
  presenceOf: (clientId: string) => Presence | undefined,
  extra: ReadonlyArray<Presence> = []
): Presence => {
  const clients = [...subscribed]
  if (clients.length === 0) return "muted"
  return mostPresent([...clients.map((id) => presenceOf(id) ?? "muted"), ...extra])
}

/** `live`: everything is spoken; `focus`: only what needs the user; `muted`: nothing. */
export const presenceAllows = (presence: Presence, kind: AnnouncementKind): boolean =>
  presence === "live" || (presence === "focus" && kind === "needs_input")

/** Needs-the-user first, then oldest first. */
export const orderAnnouncements = <A extends { readonly kind: AnnouncementKind; readonly offeredAtMs: number }>(
  items: ReadonlyArray<A>
): ReadonlyArray<A> =>
  [...items].sort((a, b) =>
    a.kind === b.kind ? a.offeredAtMs - b.offeredAtMs : a.kind === "needs_input" ? -1 : 1
  )

/** Three or more updates at once become one orchestrator catch-up instead of a queue of voices. */
export const CATCH_UP_THRESHOLD = 3

export interface FloorInput {
  /** A capture is open, or a closed one is still being transcribed and decided. */
  readonly captureOpen: boolean
  /** An utterance the user made is being answered (routing, or its reply not yet started). */
  readonly answering: boolean
  /** The gateway is still streaming an utterance's audio. */
  readonly streaming: boolean
  /** When the last utterance's audio ends on the client (start + audio duration). */
  readonly speechEndsAtMs: number
  readonly lastCaptureClosedAtMs: number
  readonly nowMs: number
  readonly gapMs: number
}

/**
 * Is the floor free for something nobody asked for? Never while the user is talking or being
 * answered, never over other speech, and not until `gapMs` after the last capture closed or the
 * last speech ended. Clients play audio in real time while the gateway streams it faster, so
 * speech counts until its estimated playback end, not the end of the stream.
 *
 * `Wait.untilMs` is when to look again; null when only an event (a capture closing, a stream
 * ending, an answer finishing) can free it.
 */
export type Floor = { readonly _tag: "Free" } | { readonly _tag: "Wait"; readonly untilMs: number | null }

export const floorState = (input: FloorInput): Floor => {
  if (input.captureOpen || input.answering || input.streaming) return { _tag: "Wait", untilMs: null }
  const freeAt = Math.max(input.speechEndsAtMs, input.lastCaptureClosedAtMs) + input.gapMs
  return input.nowMs >= freeAt ? { _tag: "Free" } : { _tag: "Wait", untilMs: freeAt }
}

/**
 * What an agent says when it speaks up on its own: its name first, so the user knows who is
 * talking without looking. A needs-input line already starts with the agent's name.
 */
export const announcementText = (name: string, kind: AnnouncementKind, spokenText: string): string => {
  const text = spokenText.trim()
  if (kind === "needs_input") return text
  return `${name} here. ${text}`
}

/** "George", "George and Bella", "George, Bella and Kim". */
export const joinNames = (names: ReadonlyArray<string>): string =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`

export interface CatchUpItem {
  readonly name: string
  readonly state: "needs_you" | "failed" | "finished"
  /** For `needs_you`: the full sentence of what it needs ("Michael wants to run a migration."). */
  readonly need?: string | undefined
}

/** The catch-up stays about this short, so it is heard rather than endured. */
export const CATCH_UP_MAX_WORDS = 45
const CATCH_UP_CLOSE = "Say a name to hear more."

const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length

const sentence = (s: string) => (/[.?!]$/.test(s) ? s : `${s}.`)

/** Names, cut to `max` with "and N others". */
const someNames = (names: ReadonlyArray<string>, max: number): string =>
  names.length <= max ? joinNames(names) : `${names.slice(0, max).join(", ")} and ${names.length - max} others`

/**
 * One orchestrator line for several updates: who needs the user and for what, who failed, who
 * finished, ending with "Say a name to hear more." It keeps to about 45 words: when the full
 * version is longer, what each agent needs is dropped first, then long name lists are cut.
 */
export const catchUpSentence = (items: ReadonlyArray<CatchUpItem>, intro?: string): string => {
  const needs = items.filter((i) => i.state === "needs_you")
  const failed = items.filter((i) => i.state === "failed").map((i) => i.name)
  const finished = items.filter((i) => i.state === "finished").map((i) => i.name)
  const opening = intro ? `${intro.trim().replace(/[:.]$/, "")}: ` : ""

  const build = (detailed: boolean, maxNames: number) => {
    const parts: Array<string> = []
    if (needs.length > 0) {
      if (detailed && needs.every((n) => n.need)) parts.push(...needs.map((n) => sentence(n.need!)))
      else parts.push(`${someNames(needs.map((n) => n.name), maxNames)} ${needs.length === 1 ? "needs" : "need"} you.`)
    }
    if (failed.length > 0) parts.push(`${someNames(failed, maxNames)} failed.`)
    if (finished.length > 0) parts.push(`${someNames(finished, maxNames)} finished.`)
    if (parts.length === 0) parts.push("Nothing new.")
    return `${opening}${parts.join(" ")} ${CATCH_UP_CLOSE}`
  }

  for (const [detailed, maxNames] of [[true, 99], [false, 99], [false, 4], [false, 2]] as const) {
    const text = build(detailed, maxNames)
    if (wordCount(text) <= CATCH_UP_MAX_WORDS) return text
  }
  return build(false, 1)
}

/** The catch-up's spoken state of an agent, from its status when the update is spoken. */
export const catchUpState = (kind: AnnouncementKind, status: string): CatchUpItem["state"] =>
  kind === "needs_input" ? "needs_you" : status === "error" ? "failed" : "finished"
