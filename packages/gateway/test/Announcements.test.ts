import { describe, expect, it } from "@effect/vitest"
import {
  announcementText,
  CATCH_UP_MAX_WORDS,
  catchUpSentence,
  catchUpState,
  effectivePresence,
  floorState,
  joinNames,
  mostPresent,
  orderAnnouncements,
  presenceAllows
} from "../src/rpc/Announcements.ts"
import { claimCapture, ignoredReasonOf, recentSpokenTexts } from "../src/rpc/VoiceGuards.ts"

const words = (s: string) => s.split(/\s+/).filter(Boolean).length

describe("presence", () => {
  it("the most present client wins; none at all is muted", () => {
    expect(mostPresent([])).toBe("muted")
    expect(mostPresent(["muted", "focus"])).toBe("focus")
    expect(mostPresent(["focus", "live", "muted"])).toBe("live")
  })

  it("only subscribed clients count; one that never said holds everything (muted)", () => {
    const said = new Map([["mac", "live" as const], ["gone", "live" as const]])
    expect(effectivePresence([], (id) => said.get(id))).toBe("muted")
    expect(effectivePresence(["phone"], (id) => said.get(id))).toBe("muted")
    expect(effectivePresence(["phone", "mac"], (id) => said.get(id))).toBe("live")
    // An old app's OpenMic counts only while someone is subscribed.
    expect(effectivePresence([], () => undefined, ["live"])).toBe("muted")
    expect(effectivePresence(["phone"], () => "muted", ["live"])).toBe("live")
  })

  it("live speaks everything, focus only what needs the user, muted nothing", () => {
    expect(presenceAllows("live", "run_settled")).toBe(true)
    expect(presenceAllows("live", "needs_input")).toBe(true)
    expect(presenceAllows("focus", "run_settled")).toBe(false)
    expect(presenceAllows("focus", "needs_input")).toBe(true)
    expect(presenceAllows("muted", "needs_input")).toBe(false)
  })
})

describe("the floor", () => {
  const base = {
    captureOpen: false,
    answering: false,
    streaming: false,
    speechEndsAtMs: 0,
    lastCaptureClosedAtMs: 0,
    nowMs: 10_000,
    gapMs: 1_500
  }

  it("is free when nobody talks and the last sound ended long enough ago", () => {
    expect(floorState(base)).toEqual({ _tag: "Free" })
  })

  it("waits for an event while the user talks, is answered, or audio still streams", () => {
    for (const busy of [{ captureOpen: true }, { answering: true }, { streaming: true }]) {
      expect(floorState({ ...base, ...busy })).toEqual({ _tag: "Wait", untilMs: null })
    }
  })

  it("waits until the gap after the estimated playback end or the last capture", () => {
    expect(floorState({ ...base, speechEndsAtMs: 9_000 })).toEqual({ _tag: "Wait", untilMs: 10_500 })
    expect(floorState({ ...base, lastCaptureClosedAtMs: 9_800, speechEndsAtMs: 9_000 })).toEqual({ _tag: "Wait", untilMs: 11_300 })
    expect(floorState({ ...base, speechEndsAtMs: 8_500 })).toEqual({ _tag: "Free" })
  })
})

describe("announcements", () => {
  it("orders needs-you first, then oldest first", () => {
    const ordered = orderAnnouncements([
      { id: "a", kind: "run_settled" as const, offeredAtMs: 1 },
      { id: "b", kind: "needs_input" as const, offeredAtMs: 5 },
      { id: "c", kind: "run_settled" as const, offeredAtMs: 0 },
      { id: "d", kind: "needs_input" as const, offeredAtMs: 2 }
    ])
    expect(ordered.map((o) => o.id)).toEqual(["d", "b", "c", "a"])
  })

  it("an agent speaking up says its name first", () => {
    expect(announcementText("George", "run_settled", "Tests pass and the PR is up.")).toBe(
      "George here. Tests pass and the PR is up."
    )
    expect(announcementText("George", "needs_input", "George wants to run a migration.")).toBe(
      "George wants to run a migration."
    )
  })

  it("joins names", () => {
    expect(joinNames(["George"])).toBe("George")
    expect(joinNames(["George", "Bella"])).toBe("George and Bella")
    expect(joinNames(["George", "Bella", "Kim"])).toBe("George, Bella and Kim")
  })

  it("the catch-up says who needs you and for what, who failed, who finished, then asks for a name", () => {
    const text = catchUpSentence([
      { name: "George", state: "finished" },
      { name: "Michael", state: "needs_you", need: "Michael wants to run a migration." },
      { name: "Bella", state: "finished" },
      { name: "Kim", state: "failed" }
    ], "While you were away")
    expect(text).toBe(
      "While you were away: Michael wants to run a migration. Kim failed. George and Bella finished. Say a name to hear more."
    )
  })

  it("the catch-up stays within about 45 words, dropping details first", () => {
    const long = "needs your approval to run an extremely long and winding shell command that touches many folders"
    const items = Array.from({ length: 9 }, (_, i) => ({
      name: `Agent${i}`,
      state: i < 3 ? "needs_you" as const : i < 5 ? "failed" as const : "finished" as const,
      need: `Agent${i} ${long}.`
    }))
    const text = catchUpSentence(items)
    expect(words(text)).toBeLessThanOrEqual(CATCH_UP_MAX_WORDS)
    expect(text).not.toContain("winding")
    expect(text).toContain("need you.")
    expect(text.endsWith("Say a name to hear more.")).toBe(true)
  })

  it("maps a held update to its catch-up state", () => {
    expect(catchUpState("needs_input", "waiting")).toBe("needs_you")
    expect(catchUpState("run_settled", "error")).toBe("failed")
    expect(catchUpState("run_settled", "done")).toBe("finished")
  })
})

describe("voice guards", () => {
  it("the echo guard sees what played within the last 20 seconds", () => {
    const lines = [
      { text: "old", startedAtMs: 0, endsAtMs: 1_000 },
      { text: "recent", startedAtMs: 20_000, endsAtMs: 25_000 },
      { text: "playing", startedAtMs: 39_000, endsAtMs: 45_000 }
    ]
    expect(recentSpokenTexts(lines, 40_000)).toEqual(["recent", "playing"])
  })

  it("the same utterance from another device in the room is a duplicate; the same device is not", () => {
    const first = claimCapture([], { clientId: "mac", openedAtMs: 1_000, closedAtMs: 3_000 })
    expect(first.duplicate).toBe(false)
    expect(claimCapture(first.next, { clientId: "phone", openedAtMs: 1_200, closedAtMs: 3_100 }).duplicate).toBe(true)
    // Within the tolerance after the first closed.
    expect(claimCapture(first.next, { clientId: "phone", openedAtMs: 4_500, closedAtMs: 6_000 }).duplicate).toBe(true)
    // Well after: a new utterance.
    expect(claimCapture(first.next, { clientId: "phone", openedAtMs: 6_000, closedAtMs: 8_000 }).duplicate).toBe(false)
    expect(claimCapture(first.next, { clientId: "mac", openedAtMs: 3_200, closedAtMs: 4_000 }).duplicate).toBe(false)
  })

  it("an empty transcript has no reason; others pass through", () => {
    expect(ignoredReasonOf("empty")).toBeUndefined()
    expect(ignoredReasonOf("echo")).toBe("echo")
  })
})
