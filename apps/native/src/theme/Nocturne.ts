import type { AgentStatus, Environment, VoicePhase } from "@swa/protocol"

/**
 * Nocturne · Living Tangle design tokens (from design/mockups/nocturne-d-synapse.html).
 * Void obsidian backdrop, bioluminescent accents, frosted dark glass, and
 * distinct shape+color semantics for Personal (warm amber circle) vs Work (cool blue rounded-square).
 */
export const Nocturne = {
  colors: {
    void: "#030305",
    surface: "rgba(12, 12, 18, 0.96)",
    surfaceElevated: "rgba(16, 16, 24, 0.94)",
    sidebar: "rgba(9, 9, 13, 0.90)",
    titlebar: "rgba(10, 10, 15, 0.88)",
    dock: "rgba(16, 16, 23, 0.88)",
    scrim: "rgba(0, 0, 0, 0.62)",
    ink: "#f6f6fa",
    ink2: "#a7a7b6",
    ink3: "#6c6c7c",
    inkOnLight: "#060609",
    glass: "rgba(255, 255, 255, 0.048)",
    glass2: "rgba(255, 255, 255, 0.088)",
    glassActive: "rgba(255, 255, 255, 0.12)",
    hair: "rgba(255, 255, 255, 0.09)",
    hairStrong: "rgba(255, 255, 255, 0.18)",
    personal: "#f3c892",
    personalBg: "rgba(243, 200, 146, 0.10)",
    personalLine: "rgba(243, 200, 146, 0.28)",
    work: "#7daeff",
    workBg: "rgba(125, 174, 255, 0.11)",
    workLine: "rgba(125, 174, 255, 0.30)",
    host: "#b0bce8",
    hostAccent: "#e6b8cc",
    you: "#dceeff",
    youAccent: "#ffffff",
    idle: "#b0bce8",
    offline: "#686a76",
    offlineBg: "rgba(38, 14, 18, 0.94)",
    offlineLine: "rgba(255, 92, 108, 0.36)",
    offlineText: "#ffd4d8",
    done: "#8ae5a6",
    doneBg: "rgba(138, 229, 166, 0.06)",
    doneLine: "rgba(138, 229, 166, 0.22)",
    error: "#ff8e99",
    errorBg: "rgba(255, 92, 108, 0.16)",
    errorLine: "rgba(255, 92, 108, 0.35)",
    codeBg: "rgba(0, 0, 0, 0.45)",
    codeText: "#d8d8e4"
  },
  radii: {
    pill: 999,
    sheet: 30,
    popover: 24,
    banner: 20,
    card: 14,
    row: 10,
    personalDot: 999,
    workDot: 2,
    personalAvatar: 999,
    workAvatar: 7,
    tagPersonal: 999,
    tagWork: 5
  },
  spacing: {
    xs: 4,
    sm: 8,
    md: 12,
    lg: 16,
    xl: 20,
    xxl: 28
  },
  layout: {
    macBreakpointWidth: 720,
    macSidebarWidth: 248,
    macDrawerWidth: 344,
    phoneTangleSize: 340,
    macTangleSize: 304
  }
} as const

export const envTheme = (env: Environment) =>
  env === "work"
    ? {
      label: "Work",
      color: Nocturne.colors.work,
      bg: Nocturne.colors.workBg,
      line: Nocturne.colors.workLine,
      dotRadius: Nocturne.radii.workDot,
      avatarRadius: Nocturne.radii.workAvatar,
      tagRadius: Nocturne.radii.tagWork
    }
    : {
      label: "Personal",
      color: Nocturne.colors.personal,
      bg: Nocturne.colors.personalBg,
      line: Nocturne.colors.personalLine,
      dotRadius: Nocturne.radii.personalDot,
      avatarRadius: Nocturne.radii.personalAvatar,
      tagRadius: Nocturne.radii.tagPersonal
    }

export const statusBadge = (status: AgentStatus) => {
  switch (status) {
    case "waiting":
      return {
        label: "Waiting",
        bg: "rgba(255, 255, 255, 0.92)",
        border: "transparent",
        text: Nocturne.colors.inkOnLight
      }
    case "working":
      return {
        label: "Working",
        bg: "rgba(255, 255, 255, 0.05)",
        border: "rgba(255, 255, 255, 0.09)",
        text: Nocturne.colors.ink2
      }
    case "done":
      return {
        label: "Done",
        bg: Nocturne.colors.doneBg,
        border: Nocturne.colors.doneLine,
        text: Nocturne.colors.done
      }
    case "error":
      return {
        label: "Error",
        bg: Nocturne.colors.errorBg,
        border: Nocturne.colors.errorLine,
        text: Nocturne.colors.error
      }
    case "idle":
      return {
        label: "Idle",
        bg: "rgba(255, 255, 255, 0.04)",
        border: "rgba(255, 255, 255, 0.07)",
        text: Nocturne.colors.ink3
      }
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
    case "HandsFree":
      return "handsfree"
    default:
      return phase.toLowerCase()
  }
}

export const phaseLabel = (phase: VoicePhase): string => {
  switch (phase) {
    case "Idle":
      return "Ready"
    case "Listening":
      return "Listening"
    case "Thinking":
      return "Thinking"
    case "HostSpeaking":
    case "AgentSpeaking":
      return "Speaking"
    case "Waiting":
      return "Needs input"
    case "HandsFree":
      return "Open mic"
    case "Offline":
      return "Offline"
  }
}

export const talkButtonLabel = (phase: VoicePhase): string => {
  switch (phase) {
    case "Listening":
      return "Release to send"
    case "Offline":
      return "Offline"
    case "HandsFree":
      return "Mic open"
    case "HostSpeaking":
    case "AgentSpeaking":
      return "Hold to interrupt"
    case "Idle":
    case "Thinking":
    case "Waiting":
      return "Hold to talk"
  }
}

export const hexWithAlpha = (hex: string, alpha: number): string => {
  const clean = hex.replace(/^#/, "")
  if (clean.length !== 6) return hex
  const r = Number.parseInt(clean.slice(0, 2), 16)
  const g = Number.parseInt(clean.slice(2, 4), 16)
  const b = Number.parseInt(clean.slice(4, 6), 16)
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return hex
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}
