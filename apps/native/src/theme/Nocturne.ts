import type { VoicePhase } from "@swa/protocol"

/** Mixes `hex` with alpha into an `rgba(...)` string; returns `hex` unchanged when it is not `#rrggbb`. */
export const hexWithAlpha = (hex: string, alpha: number): string => {
  const rgb = parseHex(hex)
  return rgb === null ? hex : `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`
}

/** `from` moved `amount` (0..1) of the way toward `to`, as `#rrggbb`; `from` when either is not `#rrggbb`. */
export const mixHex = (from: string, to: string, amount: number): string => {
  const a = parseHex(from)
  const b = parseHex(to)
  if (a === null || b === null) return from
  const channel = (i: number) =>
    Math.round(a[i]! + (b[i]! - a[i]!) * amount).toString(16).padStart(2, "0")
  return `#${channel(0)}${channel(1)}${channel(2)}`
}

const parseHex = (hex: string): readonly [number, number, number] | null => {
  const clean = hex.replace(/^#/, "")
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16)
  ]
}

const INK = "#ECEAE6"

/**
 * Nocturne: one light, one line. A near-black canvas, the orb as the only
 * light, and one warm off-white ink used at four strengths. Amber means
 * "an agent needs you" and nothing else. SF Pro (the system font) only; no
 * shadows, blur, borders or gradients on the main screen; ease-out motion.
 */
export const Nocturne = {
  colors: {
    canvas: "#050607",
    ink: INK,
    ink60: hexWithAlpha(INK, 0.6),
    ink35: hexWithAlpha(INK, 0.35),
    ink14: hexWithAlpha(INK, 0.14),
    /** Reserved for an agent that needs the user. */
    amber: "#EEB154",
    amberAccent: "#F6CD8A",
    /** The orchestrator's light. */
    pearl: "#D9DEE6",
    pearlAccent: "#E6DED2",
    /** The orb while it hears the user. */
    hearing: "#F4F6F8",
    hearingAccent: "#FFFFFF",
    /** The orb muted or offline: grey and nearly still. */
    offline: "#686A76",
    /** The user's own lines and speaker colour. */
    you: "#F4F6F8",
    youAccent: "#FFFFFF",
    /** The dimmed canvas behind the settings sheet. */
    scrim: "rgba(5, 6, 7, 0.86)"
  },
  type: {
    /** The small caps line above the caption and in sheets. */
    label: { fontSize: 11, fontWeight: "600", letterSpacing: 1.2, textTransform: "uppercase" },
    caption: { fontSize: 17, fontWeight: "400", letterSpacing: -0.2, lineHeight: 23 },
    roster: { fontSize: 12, fontWeight: "500" },
    hint: { fontSize: 12, fontWeight: "400" },
    body: { fontSize: 15, fontWeight: "400", lineHeight: 21 },
    action: { fontSize: 15, fontWeight: "500" },
    mono: { fontSize: 12, fontFamily: "Menlo", lineHeight: 17 }
  },
  motion: {
    /** A line appearing. */
    fadeInMs: 180,
    /** A line leaving. */
    fadeOutMs: 600,
    /** Sheets opening. */
    sheetMs: 280,
    /** How long the gesture hint stays after launch. */
    hintMs: 5000,
    /** Long-press to open settings. */
    longPressMs: 600
  },
  layout: {
    orbSize: 232,
    captionMaxWidth: 480,
    /** Label + two caption lines + the hint: fixed so the orb never moves. */
    lineBlockHeight: 116,
    rosterMax: 8,
    /** A swipe this far up (points) from the lower half opens the transcript. */
    swipeDistance: 60,
    /** A touch target's minimum side. */
    target: 44
  }
} as const

/** Ease-out cubic: fast start, gentle landing. */
export const easeOut = (t: number): number => 1 - (1 - t) ** 3

/** One word for the phase: the Mac menu bar's status line. */
export const phaseLabel = (phase: VoicePhase): string => {
  switch (phase) {
    case "Offline":
      return "Not connected"
    case "Muted":
      return "Muted"
    case "Listening":
      return "Listening"
    case "Hearing":
      return "Hearing you"
    case "Thinking":
      return "Thinking"
    case "HostSpeaking":
    case "AgentSpeaking":
      return "Speaking"
  }
}

/**
 * The phase as the Live Activity widget reads it: lower case, with both
 * speaking phases as `speaking` (it shows the token and checks `idle`).
 */
export const nativePhase = (phase: VoicePhase): string => {
  switch (phase) {
    case "HostSpeaking":
    case "AgentSpeaking":
      return "speaking"
    case "Listening":
      return "idle"
    case "Hearing":
      return "listening"
    default:
      return phase.toLowerCase()
  }
}
