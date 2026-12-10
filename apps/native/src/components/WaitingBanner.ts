import { Glass, Pressable } from "@effect/ui-native/kit"
import type * as Native from "@effect/ui-native/Native"
import type { Agent, AgentId } from "@swa/protocol"
import { envTheme, hexWithAlpha, Nocturne } from "../theme/Nocturne.ts"

export interface WaitingBannerProps<Msg> {
  readonly agent: Agent | null
  readonly visible: boolean
  readonly isMac: boolean
  readonly onListen: (agentId: AgentId) => Msg
}

/**
 * Floating Nocturne glass banner shown when an agent needs user input or approval.
 * Tapping immediately routes the waiting agent to speak its question.
 */
export const WaitingBanner = <Msg>(h: Native.H<Msg>, props: WaitingBannerProps<Msg>) => {
  if (!props.visible || props.agent === null) return null

  const { agent, isMac } = props
  const env = envTheme(agent.environment)

  return Pressable(h, {
    onPress: props.onListen(agent.id),
    props: { pressedStyle: { opacity: 0.9 } }
  })
    .prop("testID", "waiting-banner")
    .prop("role", "button")
    .prop("accessibilityLabel", `${agent.persona.name} has a question. Tap to listen.`)
    .style({
      position: "absolute",
      top: isMac ? 14 : 10,
      right: 14,
      left: isMac ? undefined : 14,
      width: isMac ? 336 : undefined,
      zIndex: 25
    })
    .children(
      Glass(h, { props: { cornerRadius: Nocturne.radii.banner, material: "hudWindow" } })
        .style({
          flexDirection: "row",
          alignItems: "center",
          gap: 11,
          paddingVertical: 11,
          paddingHorizontal: 13,
          borderRadius: Nocturne.radii.banner,
          backgroundColor: Nocturne.colors.surfaceElevated,
          borderWidth: 1,
          borderColor: hexWithAlpha(agent.persona.colorHex, 0.45)
        })
        .children(
          h.view
            .style({
              width: 34,
              height: 34,
              borderRadius: 11,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: hexWithAlpha(agent.persona.colorHex, 0.18),
              borderWidth: 1,
              borderColor: hexWithAlpha(agent.persona.colorHex, 0.55)
            })
            .children(
              h.text
                .style({
                  color: agent.persona.colorHex,
                  fontSize: 14,
                  fontWeight: "700"
                })
                .children(agent.persona.name.slice(0, 1))
            ),
          h.view
            .style({ flex: 1, gap: 3 })
            .children(
              h.text
                .prop("testID", "waiting-banner-title")
                .prop("numberOfLines", 1)
                .style({
                  color: Nocturne.colors.ink,
                  fontSize: 13.5,
                  fontWeight: "600"
                })
                .children(`${agent.persona.name} has a question`),
              h.view
                .style({ flexDirection: "row", alignItems: "center", gap: 6 })
                .children(
                  h.view
                    .style({
                      paddingHorizontal: 6,
                      paddingVertical: 1.5,
                      borderRadius: env.tagRadius,
                      borderWidth: 1,
                      borderColor: env.line,
                      backgroundColor: env.bg
                    })
                    .children(
                      h.text
                        .style({
                          color: env.color,
                          fontSize: 9.5,
                          fontWeight: "700",
                          letterSpacing: 0.7,
                          textTransform: "uppercase"
                        })
                        .children(env.label)
                    ),
                  h.text
                    .prop("numberOfLines", 1)
                    .style({
                      color: Nocturne.colors.ink2,
                      fontSize: 12,
                      flexShrink: 1
                    })
                    .children(agent.title)
                )
            ),
          h.view
            .style({
              paddingHorizontal: 12,
              paddingVertical: 6,
              borderRadius: Nocturne.radii.pill,
              backgroundColor: Nocturne.colors.ink
            })
            .children(
              h.text
                .style({
                  color: Nocturne.colors.inkOnLight,
                  fontSize: 12,
                  fontWeight: "600"
                })
                .children("Listen")
            )
        )
    )
}
