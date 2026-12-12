import { Pressable } from "@effect/ui-native/kit"
import type * as Native from "@effect/ui-native/Native"
import type { Agent, AgentId } from "@swa/protocol"
import { envTheme, hexWithAlpha, Nocturne } from "../theme/Nocturne.ts"
import { GlassBackdrop } from "./GlassBackdrop.ts"

export interface WaitingBannerProps<Msg> {
  readonly agent: Agent | null
  readonly visible: boolean
  readonly isMac: boolean
  readonly onListen: (agentId: AgentId) => Msg
  /** Approve / decline, or pick one of a question's answers, without speaking. */
  readonly onRespond: (
    agentId: AgentId,
    decision: "accept" | "decline",
    answer: string | null
  ) => Msg
}

export interface BannerChoice {
  readonly key: string
  readonly label: string
  readonly decision: "accept" | "decline"
  readonly answer: string | null
}

/**
 * The quick answers the banner offers for an agent's pending request. None
 * for the gateway's placeholder (`requestId: "pending"`), which has no
 * request to answer yet.
 */
export const bannerChoices = (agent: Agent): ReadonlyArray<BannerChoice> => {
  const pending = agent.pending
  if (pending === null || pending.requestId === "pending") return []
  if (pending.kind === "approval") {
    return [
      { key: "accept", label: "Approve", decision: "accept", answer: null },
      { key: "decline", label: "Decline", decision: "decline", answer: null }
    ]
  }
  return pending.options.slice(0, 3).map((option, i) => ({
    key: `option-${i}`,
    label: option,
    decision: "accept" as const,
    answer: option
  }))
}

/** The banner's headline, from what the agent wants: an approval, an answer, or to be heard. */
export const bannerTitle = (agent: Agent): string => {
  const name = agent.persona.name
  if (agent.status !== "waiting" || agent.pending === null) return `${name} has an update`
  return agent.pending.kind === "approval" ? `${name} needs your approval` : `${name} has a question`
}

/** The gateway's summary when it has not yet learned what an agent waits on. */
const PLACEHOLDER_SUMMARY = "Waiting for your input"

/**
 * The banner's second line: the words HearWaiting will play when the gateway sent them, else
 * what the agent waits on ("Wants to write a file in the .claude folder", or its question).
 */
export const bannerSummary = (agent: Agent): string | null => {
  if (agent.unheardSummary) return agent.unheardSummary
  const pending = agent.status === "waiting" ? agent.pending : null
  return pending && pending.summary !== PLACEHOLDER_SUMMARY ? pending.summary : null
}

/**
 * Floating Nocturne glass banner shown when an agent needs user input or approval.
 * Tapping immediately routes the waiting agent to speak its question.
 */
export const WaitingBanner = <Msg>(h: Native.H<Msg>, props: WaitingBannerProps<Msg>) => {
  if (!props.visible || props.agent === null) return null

  const { agent, isMac } = props
  const env = envTheme(agent.environment)

  const choices = bannerChoices(agent)
  const title = bannerTitle(agent)
  const summary = bannerSummary(agent)
  const choiceRow = choices.length === 0 ? null : h.view
    .prop("testID", "waiting-banner-choices")
    .style({ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 8, paddingHorizontal: 4 })
    .children(
      ...choices.map((choice) =>
        Pressable(h, {
          onPress: props.onRespond(agent.id, choice.decision, choice.answer),
          props: { pressedStyle: { opacity: 0.8 } }
        })
          .key(choice.key)
          .prop("testID", `waiting-banner-${choice.key}`)
          .prop("role", "button")
          .prop("accessibilityLabel", `${choice.label}, for ${agent.persona.name}`)
          .style({
            paddingHorizontal: 12,
            paddingVertical: 6,
            borderRadius: Nocturne.radii.pill,
            borderWidth: 1,
            borderColor: choice.decision === "decline"
              ? Nocturne.colors.hairStrong
              : hexWithAlpha(agent.persona.colorHex, 0.6),
            backgroundColor: choice.decision === "decline"
              ? Nocturne.colors.surfaceElevated
              : hexWithAlpha(agent.persona.colorHex, 0.2)
          })
          .children(
            h.text
              .prop("numberOfLines", 1)
              .style({ color: Nocturne.colors.ink, fontSize: 12, fontWeight: "600", maxWidth: 160 })
              .children(choice.label)
          )
      )
    )

  return h.view
    .prop("testID", "waiting-banner-container")
    .style({
      position: "absolute",
      top: isMac ? 14 : 10,
      right: 14,
      left: isMac ? undefined : 14,
      width: isMac ? 336 : undefined,
      zIndex: 25
    })
    .children(
      Pressable(h, {
        onPress: props.onListen(agent.id),
        props: { pressedStyle: { opacity: 0.9 } }
      })
        .prop("testID", "waiting-banner")
        .prop("role", "button")
        .prop("accessibilityLabel", `${title}${summary === null ? "" : `: ${summary}`}. Tap to listen.`)
        .children(
      h.view
        .style({
          flexDirection: "row",
          alignItems: "center",
          gap: 11,
          paddingVertical: 11,
          paddingHorizontal: 13,
          borderRadius: Nocturne.radii.banner,
          backgroundColor: Nocturne.colors.surfaceElevated,
          borderWidth: 1,
          borderColor: hexWithAlpha(agent.persona.colorHex, 0.45),
          overflow: "hidden"
        })
        .children(
          GlassBackdrop(h, "hudWindow"),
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
                .children(title),
              summary !== null &&
                h.text
                  .prop("testID", "waiting-banner-summary")
                  .prop("numberOfLines", 2)
                  .style({ color: Nocturne.colors.ink2, fontSize: 12.5, lineHeight: 16 })
                  .children(summary),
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
        ),
      choiceRow
    )
}
