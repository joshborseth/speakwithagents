import {
  Agent,
  AgentId,
  HOST_MOVEMENT,
  HOST_PERSONA,
  MovementSignature,
  Presence,
  TranscriptItem,
  VoicePhase
} from "@swa/protocol"
import { Schema } from "effect"
import type { GatewaySettingsState } from "../services/GatewaySettings.ts"
import { hexWithAlpha, mixHex, Nocturne } from "../theme/Nocturne.ts"
import type { LivingTangleProps } from "./LivingTangle.ts"

/** The app-side `VoiceSnapshot` (see `machine/VoiceMachine.ts`), as the screen's Model holds it. */
export const ScreenSnapshot = Schema.Struct({
  phase: VoicePhase,
  muted: Schema.Boolean,
  presence: Presence,
  connected: Schema.Boolean,
  agents: Schema.Array(Agent),
  transcript: Schema.Array(TranscriptItem),
  activeSpeaker: Schema.Struct({
    kind: Schema.Literals(["host", "agent", "you", "offline"]),
    agentId: Schema.NullOr(AgentId),
    name: Schema.String,
    threadTitle: Schema.String,
    environment: Schema.Literals(["personal", "work", "both", "offline"]),
    colorHex: Schema.String,
    accentHex: Schema.String,
    movement: MovementSignature
  }),
  caption: Schema.String,
  needsYouAgentId: Schema.NullOr(AgentId)
})
export type ScreenSnapshot = typeof ScreenSnapshot.Type

/** What the screen shows before the session's first snapshot: listening, nothing said. */
export const INITIAL_SNAPSHOT: ScreenSnapshot = {
  phase: "Listening",
  muted: false,
  presence: "live",
  connected: true,
  agents: [],
  transcript: [],
  activeSpeaker: {
    kind: "host",
    agentId: null,
    name: HOST_PERSONA.name,
    threadTitle: "",
    environment: "both",
    colorHex: Nocturne.colors.pearl,
    accentHex: Nocturne.colors.pearlAccent,
    movement: HOST_MOVEMENT
  },
  caption: "",
  needsYouAgentId: null
}

const speaking = (phase: VoicePhase) => phase === "HostSpeaking" || phase === "AgentSpeaking"

/** Whether an agent waits on the user: a question or approval, or a reply not yet heard. */
export const agentNeedsYou = (snapshot: ScreenSnapshot, agent: Agent): boolean =>
  agent.id === snapshot.needsYouAgentId || agent.status === "waiting" || agent.unheardSummary !== undefined

/** Whether the screen should follow the microphone or playback level. */
export const followsLevel = (phase: VoicePhase): boolean => phase === "Hearing" || speaking(phase)

/**
 * The orb for a snapshot. The orchestrator is pearl, the user near-white,
 * an agent its own colour; muted and offline are grey and nearly still. An
 * agent waiting on the user tints the resting orb amber with a heartbeat.
 */
export const orbFor = (snapshot: ScreenSnapshot, level: number): LivingTangleProps => {
  const calm = HOST_MOVEMENT
  const base = {
    level: followsLevel(snapshot.phase) ? level : 0,
    breathRate: calm.breathRate,
    tightness: calm.tightness,
    sparkRate: calm.sparkRate,
    twitchiness: calm.twitchiness,
    writheSpeed: calm.writheSpeed,
    waiting: false
  }
  const pearl = { colorHex: Nocturne.colors.pearl, accentHex: Nocturne.colors.pearlAccent }
  switch (snapshot.phase) {
    case "Offline":
    case "Muted":
      return { ...base, phase: "offline", colorHex: Nocturne.colors.offline, accentHex: Nocturne.colors.offline }
    case "Listening":
      return snapshot.needsYouAgentId !== null
        ? {
          ...base,
          phase: "idle",
          colorHex: Nocturne.colors.amber,
          accentHex: Nocturne.colors.amberAccent,
          waiting: true
        }
        : { ...base, phase: "idle", ...pearl }
    case "Hearing":
      return {
        ...base,
        phase: "hearing",
        colorHex: Nocturne.colors.hearing,
        accentHex: Nocturne.colors.hearingAccent
      }
    case "Thinking":
      return { ...base, phase: "thinking", ...pearl }
    case "HostSpeaking":
      return { ...base, phase: "hostspeaking", ...pearl }
    case "AgentSpeaking": {
      const movement = snapshot.activeSpeaker.movement
      return {
        ...base,
        phase: "agentspeaking",
        colorHex: snapshot.activeSpeaker.colorHex,
        accentHex: snapshot.activeSpeaker.accentHex,
        breathRate: movement.breathRate,
        tightness: movement.tightness,
        sparkRate: movement.sparkRate,
        twitchiness: movement.twitchiness,
        writheSpeed: movement.writheSpeed
      }
    }
  }
}

/** The text under the orb: a small label, the line itself, and the line's colour. */
export const Line = Schema.Struct({
  /** Identifies the line's speaker and kind; a new key fades the line in. */
  key: Schema.String,
  label: Schema.NullOr(Schema.String),
  text: Schema.String,
  detail: Schema.NullOr(Schema.String),
  color: Schema.String,
  /** A status line (Muted, Not connected) rather than something said. */
  status: Schema.Boolean
})
export type Line = typeof Line.Type

/** Why the gateways are not connected, from the settings' per-gateway status. */
export const offlineReason = (settings: GatewaySettingsState): string => {
  const failed = (["personal", "work"] as const).find((env) => settings.status[env]._tag === "Failed")
  if (failed !== undefined) {
    const state = settings.status[failed]
    const reason = state._tag === "Failed" ? state.reason : ""
    return `${failed === "personal" ? "Gateway" : "Second gateway"}: ${reason}. Retrying…`
  }
  if (settings.status.personal._tag === "Connecting" || settings.status.work._tag === "Connecting") {
    return "Connecting to your gateway…"
  }
  return "Gateway unreachable. Retrying…"
}

/** Quiet or a lost microphone: the dim `Muted` phase without the hard mute. */
const resting = (snapshot: ScreenSnapshot) => snapshot.phase === "Muted" && !snapshot.muted

/**
 * The one line for a snapshot. Muted and Offline say so quietly, with the
 * reason underneath: a line passing by while muted, the connection's state
 * while offline. Quiet ("Quiet. Say “Nova”.") and a lost microphone
 * ("Reconnecting the microphone…") are the session's caption, as a status line.
 * Otherwise the caption shows when there is one, labelled with the
 * speaker's name while someone speaks, or the orchestrator's while it
 * thinks. An empty caption in plain listening shows nothing.
 */
export const lineFor = (snapshot: ScreenSnapshot, settings: GatewaySettingsState): Line | null => {
  if (resting(snapshot)) {
    const text = snapshot.caption.trim()
    return { key: `resting-${text}`, label: null, text, detail: null, color: Nocturne.colors.ink35, status: true }
  }
  if (snapshot.phase === "Muted") {
    const reason = snapshot.caption.trim()
    return {
      key: "muted",
      label: null,
      text: "Muted",
      detail: reason.length > 0 && reason !== "Muted" ? reason : null,
      color: Nocturne.colors.ink35,
      status: true
    }
  }
  if (snapshot.phase === "Offline") {
    return {
      key: "offline",
      label: null,
      text: "Not connected",
      detail: settings.mode === "live" ? offlineReason(settings) : null,
      color: Nocturne.colors.ink35,
      status: true
    }
  }
  const caption = snapshot.caption.trim()
  if (caption.length === 0) return null
  const speaker = snapshot.activeSpeaker
  const label = speaking(snapshot.phase)
    ? speaker.name
    : snapshot.phase === "Thinking"
    ? HOST_PERSONA.name
    : null
  const color = snapshot.phase === "AgentSpeaking"
    ? mixHex(speaker.colorHex, "#FFFFFF", 0.72)
    : Nocturne.colors.ink
  return {
    key: `${snapshot.phase === "AgentSpeaking" ? speaker.agentId ?? speaker.name : label ?? "you"}`,
    label,
    text: caption,
    detail: null,
    color,
    status: false
  }
}

/** One name in the fleet row. */
export interface RosterEntry {
  readonly id: AgentId
  readonly personaId: string
  readonly name: string
  readonly dotHex: string
  readonly textHex: string
  readonly needsYou: boolean
}

export interface Roster {
  readonly entries: ReadonlyArray<RosterEntry>
  /** Agents left out past the cap. */
  readonly more: number
}

/** The first word of a persona name: "George", not "George the Builder". */
const firstName = (name: string): string => name.trim().split(/\s+/)[0] ?? name

/**
 * The fleet row: agents that need the user first, then the one speaking,
 * then those working, then the rest, each group in the session's order,
 * capped at `Nocturne.layout.rosterMax` with the remainder counted.
 */
export const rosterFor = (snapshot: ScreenSnapshot): Roster => {
  const speakingId = snapshot.phase === "AgentSpeaking" ? snapshot.activeSpeaker.agentId : null
  const rank = (agent: Agent): number =>
    agentNeedsYou(snapshot, agent)
      ? agent.id === snapshot.needsYouAgentId ? 0 : 1
      : agent.id === speakingId
      ? 2
      : agent.status === "working"
      ? 3
      : 4
  const ranked = snapshot.agents
    .map((agent, index) => ({ agent, index, rank: rank(agent) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
  const max = Nocturne.layout.rosterMax
  const shown = ranked.length > max ? ranked.slice(0, max - 1) : ranked
  return {
    entries: shown.map(({ agent, rank }) => {
      const needsYou = rank <= 1
      const alpha = needsYou || rank === 2 ? 1 : rank === 3 ? 0.7 : 0.45
      return {
        id: agent.id,
        personaId: agent.persona.id,
        name: firstName(agent.persona.name),
        dotHex: needsYou ? Nocturne.colors.amber : withAlpha(agent.persona.colorHex, alpha),
        textHex: needsYou ? Nocturne.colors.amber : withAlpha(Nocturne.colors.ink, alpha),
        needsYou
      }
    }),
    more: ranked.length - shown.length
  }
}

const withAlpha = (hex: string, alpha: number) => alpha >= 1 ? hex : hexWithAlpha(hex, alpha)

/** What a tap on the screen does, for VoiceOver. */
export const surfaceLabel = (snapshot: ScreenSnapshot): string =>
  snapshot.muted
    ? "Muted. Tap to start listening."
    : resting(snapshot)
    ? snapshot.presence === "muted" && snapshot.caption.startsWith("Quiet")
      ? "Quiet. Tap to wake."
      : `${snapshot.caption.replace(/[.…]+$/, "")}. Tap to try again.`
    : snapshot.phase === "Offline"
    ? "Not connected. Tap to mute."
    : "Listening. Tap to mute."

/** The fleet row read aloud: "Agents: George needs you, Bella, Puck". Empty with no agents. */
export const rosterSummary = (roster: Roster): string =>
  roster.entries.length === 0
    ? ""
    : `Agents: ${roster.entries.map((e) => e.needsYou ? `${e.name} needs you` : e.name).join(", ")}${
      roster.more > 0 ? `, and ${roster.more} more` : ""
    }`
