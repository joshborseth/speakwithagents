import { Pressable, SFSymbol } from "@effect/ui-native/kit"
import type * as Native from "@effect/ui-native/Native"
import type { Agent, AgentId, VoicePhase } from "@swa/protocol"
import { envTheme, hexWithAlpha, Nocturne, statusBadge } from "../theme/Nocturne.ts"
import { GlassBackdrop } from "./GlassBackdrop.ts"
import { needsYou } from "../machine/Attention.ts"

export interface AgentCapsuleProps<Msg> {
  readonly agents: ReadonlyArray<Agent>
  readonly focusedAgentId: AgentId | null
  readonly activeSpeakerAgentId: AgentId | null
  readonly phase: VoicePhase
  readonly open: boolean
  readonly onToggle: Msg
  readonly onClose: Msg
  readonly onFocusAgent: (agentId: AgentId | null) => Msg
}

export const AgentRow = <Msg>(
  h: Native.H<Msg>,
  options: {
    readonly agent: Agent
    readonly active: boolean
    readonly onSelect: Msg
    readonly testIdPrefix: string
  }
) => {
  const { active, agent, onSelect, testIdPrefix } = options
  const env = envTheme(agent.environment)
  const badge = statusBadge(agent.status)

  return Pressable(h, {
    onPress: onSelect,
    props: {
      pressedStyle: { backgroundColor: Nocturne.colors.glass2 }
    }
  })
    .prop("testID", `${testIdPrefix}-agent-${agent.persona.id}`)
    .prop("role", "button")
    .prop("accessibilityLabel", `${agent.persona.name}, ${env.label}, ${agent.title}, ${badge.label}`)
    .style({
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: Nocturne.radii.row,
      borderWidth: 1,
      borderColor: active ? hexWithAlpha(agent.persona.colorHex, 0.48) : "transparent",
      backgroundColor: active ? Nocturne.colors.glass2 : "transparent"
    })
    .children(
      h.view
        .style({
          width: 26,
          height: 26,
          borderRadius: env.avatarRadius,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: hexWithAlpha(agent.persona.colorHex, active ? 0.34 : 0.2),
          borderWidth: 1.5,
          borderColor: active ? agent.persona.colorHex : hexWithAlpha(agent.persona.colorHex, 0.65)
        })
        .children(
          h.text
            .style({
              color: Nocturne.colors.ink,
              fontSize: 11,
              fontWeight: "600"
            })
            .children(agent.persona.name.slice(0, 1))
        ),
      h.view
        .style({ flex: 1, gap: 2 })
        .children(
          h.text
            .prop("numberOfLines", 1)
            .style({
              color: Nocturne.colors.ink,
              fontSize: 13,
              fontWeight: "600"
            })
            .children(agent.persona.name),
          h.text
            .prop("numberOfLines", 1)
            .style({
              color: Nocturne.colors.ink3,
              fontSize: 11
            })
            .children(agent.title)
        ),
      h.view
        .style({
          paddingHorizontal: 8,
          paddingVertical: 3,
          borderRadius: Nocturne.radii.pill,
          backgroundColor: badge.bg,
          borderWidth: 1,
          borderColor: badge.border
        })
        .children(
          h.text
            .style({
              color: badge.text,
              fontSize: 10.5,
              fontWeight: agent.status === "waiting" ? "700" : "500"
            })
            .children(badge.label)
        )
    )
}

export const AgentSectionHeader = <Msg>(
  h: Native.H<Msg>,
  env: "personal" | "work"
) => {
  const theme = envTheme(env)
  return h.view
    .style({
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      marginTop: 10,
      marginBottom: 4,
      paddingHorizontal: 8
    })
    .children(
      h.view.style({
        width: 6,
        height: 6,
        borderRadius: theme.dotRadius,
        borderWidth: 1.3,
        borderColor: theme.color,
        backgroundColor: env === "work" ? theme.color : "transparent"
      }),
      h.text
        .style({
          color: theme.color,
          fontSize: 10,
          fontWeight: "600",
          letterSpacing: 1.1,
          textTransform: "uppercase"
        })
        .children(theme.label)
    )
}

/**
 * iPhone centered live status capsule ("All agents · 2 waiting") with Personal
 * circles and Work rounded-squares.
 */
export const AgentCapsule = <Msg>(h: Native.H<Msg>, props: AgentCapsuleProps<Msg>) => {
  const waitingCount = props.agents.filter(needsYou).length
  const focused = props.focusedAgentId
    ? props.agents.find((a) => a.id === props.focusedAgentId)
    : undefined

  const capsuleText = focused
    ? `${focused.persona.name} · ${envTheme(focused.environment).label}`
    : "All agents"
  const waitBadge =
    props.phase === "Offline"
      ? "Offline"
      : waitingCount > 0
      ? `${waitingCount} waiting`
      : `${props.agents.length} live`

  // Centered on the screen, with the gear's width (14 + 38 + 8) kept clear on
  // both sides so a long label can't run under it.
  return h.view
    .style({
      alignSelf: "stretch",
      alignItems: "center",
      paddingHorizontal: 60,
      zIndex: 12
    })
    .children(
      Pressable(h, {
        onPress: props.onToggle,
        props: {
          pressedStyle: { opacity: 0.85 },
          hitSlop: 8
        }
      })
        .prop("testID", "agent-capsule")
        .prop("role", "button")
        .prop("accessibilityLabel", `${capsuleText}, ${waitBadge}`)
        .prop("accessibilityState", { expanded: props.open })
        .style({ maxWidth: "100%" })
        .children(
          h.view
            .style({
              flexDirection: "row",
              alignItems: "center",
              gap: 9,
              height: 38,
              paddingLeft: 12,
              paddingRight: 14,
              borderRadius: Nocturne.radii.pill,
              backgroundColor: props.open ? Nocturne.colors.glassActive : Nocturne.colors.glass,
              borderWidth: 1,
              borderColor: props.open ? Nocturne.colors.hairStrong : Nocturne.colors.hair,
              overflow: "hidden"
            })
            .children(
              GlassBackdrop(h, "ultraThin"),
              h.view
                .style({ flexDirection: "row", alignItems: "center", gap: 4 })
                .children(
                  ...props.agents.map((agent) => {
                    const theme = envTheme(agent.environment)
                    const isWaiting = needsYou(agent)
                    return h.view
                      .key(agent.id)
                      .style({
                        width: 6,
                        height: 6,
                        borderRadius: theme.dotRadius,
                        backgroundColor: agent.persona.colorHex,
                        opacity: isWaiting ? 1 : 0.82,
                        borderWidth: isWaiting ? 1 : 0,
                        borderColor: isWaiting ? Nocturne.colors.ink : "transparent"
                      })
                  })
                ),
              h.text
                .prop("testID", "capsule-label")
                .prop("numberOfLines", 1)
                .style({
                  flexShrink: 1,
                  color: Nocturne.colors.ink,
                  fontSize: 13,
                  fontWeight: "600"
                })
                .children(capsuleText),
              h.view.style({
                width: 1,
                height: 14,
                backgroundColor: "rgba(255, 255, 255, 0.14)"
              }),
              h.view
                .style({
                  paddingHorizontal: 7,
                  paddingVertical: 2,
                  borderRadius: Nocturne.radii.pill,
                  backgroundColor:
                    props.phase === "Offline"
                      ? Nocturne.colors.errorBg
                      : waitingCount > 0
                      ? "rgba(255, 255, 255, 0.92)"
                      : Nocturne.colors.glass2
                })
                .children(
                  h.text
                    .prop("testID", "capsule-wait-badge")
                    .style({
                      color:
                        props.phase === "Offline"
                          ? Nocturne.colors.error
                          : waitingCount > 0
                          ? Nocturne.colors.inkOnLight
                          : Nocturne.colors.ink2,
                      fontSize: 11,
                      fontWeight: "700"
                    })
                    .children(waitBadge)
                ),
              SFSymbol(h, {
                props: {
                  name: props.open ? "chevron.up" : "chevron.down",
                  size: 11,
                  weight: "semibold",
                  tint: props.open ? Nocturne.colors.ink : Nocturne.colors.ink3
                },
                fallback: h.text
                  .style({ color: Nocturne.colors.ink3, fontSize: 11 })
                  .children(props.open ? "▴" : "▾")
              })
            )
        )
    )
}

/**
 * Expandable iPhone agent switcher popover anchored below the status capsule.
 */
export const AgentSwitcherPopover = <Msg>(h: Native.H<Msg>, props: AgentCapsuleProps<Msg>) => {
  if (!props.open) return null

  const personal = props.agents.filter((a) => a.environment === "personal")
  const work = props.agents.filter((a) => a.environment === "work")

  return h.view
    .prop("testID", "agent-switcher-overlay")
    .style({
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      zIndex: 18
    })
    .children(
      Pressable(h, { onPress: props.onClose })
        .prop("testID", "agent-switcher-scrim")
        .style({
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: Nocturne.colors.scrim
        }),
      h.view
        .prop("testID", "agent-switcher-popover")
        .style({
          position: "absolute",
          top: 64,
          left: 16,
          right: 16,
          borderRadius: Nocturne.radii.popover,
          backgroundColor: Nocturne.colors.surface,
          borderWidth: 1,
          borderColor: Nocturne.colors.hairStrong,
          padding: 12,
          gap: 4,
          overflow: "hidden"
        })
        .children(
          GlassBackdrop(h, "popover"),
          Pressable(h, {
            onPress: props.onFocusAgent(null),
            props: { pressedStyle: { backgroundColor: Nocturne.colors.glassActive } }
          })
            .prop("testID", "phone-focus-auto")
            .prop("role", "button")
            .style({
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingHorizontal: 10,
              paddingVertical: 10,
              borderRadius: 12,
              backgroundColor:
                props.focusedAgentId === null ? Nocturne.colors.glass2 : Nocturne.colors.glass,
              borderWidth: 1,
              borderColor:
                props.focusedAgentId === null ? Nocturne.colors.hairStrong : Nocturne.colors.hair
            })
            .children(
              SFSymbol(h, {
                props: {
                  name: "sparkles",
                  size: 13,
                  tint: Nocturne.colors.host
                },
                fallback: h.text.style({ color: Nocturne.colors.host, fontSize: 12 }).children("✦")
              }),
              h.text
                .style({
                  color: Nocturne.colors.ink,
                  fontSize: 12.5,
                  fontWeight: "600"
                })
                .children("Auto"),
              h.text
                .style({
                  color: Nocturne.colors.ink2,
                  fontSize: 12
                })
                .children("· Host routes to the right agent")
            ),
          personal.length > 0 && AgentSectionHeader(h, "personal"),
          ...personal.map((agent) =>
            AgentRow(h, {
              agent,
              active: props.focusedAgentId === agent.id || props.activeSpeakerAgentId === agent.id,
              onSelect: props.onFocusAgent(agent.id),
              testIdPrefix: "phone"
            }).key(agent.id)
          ),
          work.length > 0 && AgentSectionHeader(h, "work"),
          ...work.map((agent) =>
            AgentRow(h, {
              agent,
              active: props.focusedAgentId === agent.id || props.activeSpeakerAgentId === agent.id,
              onSelect: props.onFocusAgent(agent.id),
              testIdPrefix: "phone"
            }).key(agent.id)
          )
        )
    )
}
