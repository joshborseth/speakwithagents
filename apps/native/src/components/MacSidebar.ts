import { Pressable, SFSymbol } from "@effect/ui-native/kit"
import type * as Native from "@effect/ui-native/Native"
import type { Agent, AgentId } from "@swa/protocol"
import { Nocturne } from "../theme/Nocturne.ts"
import { AgentRow, AgentSectionHeader } from "./AgentCapsule.ts"

export interface MacSidebarProps<Msg> {
  readonly agents: ReadonlyArray<Agent>
  readonly focusedAgentId: AgentId | null
  readonly activeSpeakerAgentId: AgentId | null
  readonly onFocusAgent: (agentId: AgentId | null) => Msg
}

/**
 * macOS left sidebar with Auto routing toggle, Personal agents, and Work agents.
 */
export const MacSidebar = <Msg>(h: Native.H<Msg>, props: MacSidebarProps<Msg>) => {
  const personal = props.agents.filter((a) => a.environment === "personal")
  const work = props.agents.filter((a) => a.environment === "work")

  return h.view
    .prop("testID", "mac-sidebar")
    .style({
      width: Nocturne.layout.macSidebarWidth,
      backgroundColor: Nocturne.colors.sidebar,
      borderRightWidth: 1,
      borderRightColor: Nocturne.colors.hair,
      paddingHorizontal: 10,
      paddingVertical: 12
    })
    .children(
      Pressable(h, {
        onPress: props.onFocusAgent(null),
        props: { pressedStyle: { backgroundColor: Nocturne.colors.glassActive } }
      })
        .prop("testID", "mac-focus-auto")
        .prop("role", "button")
        .style({
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 9,
          borderRadius: 11,
          marginBottom: 6,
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
            .style({ color: Nocturne.colors.ink, fontSize: 12, fontWeight: "600" })
            .children("Auto"),
          h.text
            .style({ color: Nocturne.colors.ink2, fontSize: 12 })
            .children("· Host routes")
        ),
      h.scroll
        .prop("showsVerticalScrollIndicator", false)
        .style({ flex: 1 })
        .children(
          personal.length > 0 && AgentSectionHeader(h, "personal"),
          ...personal.map((agent) =>
            AgentRow(h, {
              agent,
              active: props.focusedAgentId === agent.id || props.activeSpeakerAgentId === agent.id,
              onSelect: props.onFocusAgent(agent.id),
              testIdPrefix: "mac"
            }).key(agent.id)
          ),
          work.length > 0 && AgentSectionHeader(h, "work"),
          ...work.map((agent) =>
            AgentRow(h, {
              agent,
              active: props.focusedAgentId === agent.id || props.activeSpeakerAgentId === agent.id,
              onSelect: props.onFocusAgent(agent.id),
              testIdPrefix: "mac"
            }).key(agent.id)
          )
        )
    )
}
