import type { SttResult } from "@swa/protocol"
import type { IgnoreReason } from "../t3/Addressing.ts"

/**
 * The pure guards on the always-listening mic path: what this gateway said recently (the echo
 * guard's input) and the same utterance arriving from two devices in one room.
 */

/** One utterance this gateway spoke, with when its audio ends on the client. */
export interface SpokenLine {
  readonly text: string
  readonly startedAtMs: number
  /** Start + audio duration so far (clients play in real time; the stream runs faster). */
  readonly endsAtMs: number
}

/** How far back the echo guard looks. */
export const ECHO_WINDOW_MS = 20_000
/** How many spoken lines are remembered at most. */
export const SPOKEN_MEMORY = 16

/** Texts whose audio was still playing within the last `windowMs`, newest last. */
export const recentSpokenTexts = (
  lines: ReadonlyArray<SpokenLine>,
  nowMs: number,
  windowMs = ECHO_WINDOW_MS
): ReadonlyArray<string> => lines.filter((l) => l.endsAtMs >= nowMs - windowMs).map((l) => l.text)

/** A mic session that was answered: kept briefly so another device's copy of it is left alone. */
export interface HandledCapture {
  readonly clientId: string
  readonly openedAtMs: number
  readonly closedAtMs: number
}

/** Two captures this close (or overlapping) are the same utterance heard twice. */
export const DUPLICATE_TOLERANCE_MS = 2_000
const HANDLED_MEMORY = 16
const HANDLED_KEEP_MS = 30_000

/**
 * Claims a capture for answering. A capture from a different client that overlaps (within
 * `DUPLICATE_TOLERANCE_MS`) one already claimed is the same utterance from another device in
 * the room: `duplicate`. Otherwise it is remembered and answered. Captures from one client never
 * count as duplicates of each other (the user said two things).
 */
export const claimCapture = (
  handled: ReadonlyArray<HandledCapture>,
  capture: HandledCapture,
  toleranceMs = DUPLICATE_TOLERANCE_MS
): { readonly duplicate: boolean; readonly next: ReadonlyArray<HandledCapture> } => {
  const kept = handled.filter((h) => capture.closedAtMs - h.closedAtMs < HANDLED_KEEP_MS)
  const duplicate = kept.some((h) =>
    h.clientId !== capture.clientId &&
    capture.openedAtMs <= h.closedAtMs + toleranceMs &&
    h.openedAtMs <= capture.closedAtMs + toleranceMs
  )
  return { duplicate, next: duplicate ? kept : [...kept, capture].slice(-HANDLED_MEMORY) }
}

export type IgnoredReason = NonNullable<SttResult["ignoredReason"]>

/** The app-facing reason for an addressing decision; an empty transcript has none. */
export const ignoredReasonOf = (reason: IgnoreReason): IgnoredReason | undefined =>
  reason === "empty" ? undefined : reason

export const wordCountOf = (text: string): number => text.split(/\s+/).filter(Boolean).length
