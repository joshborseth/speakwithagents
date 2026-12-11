import { Pressable } from "@effect/ui-native/kit"
import type * as Native from "@effect/ui-native/Native"
import type { TranscriptItem } from "@swa/protocol"
import { envTheme, hexWithAlpha, Nocturne } from "../theme/Nocturne.ts"
import { GlassBackdrop } from "./GlassBackdrop.ts"

export interface TranscriptPanelProps<Msg> {
  readonly open: boolean
  readonly isMac: boolean
  readonly items: ReadonlyArray<TranscriptItem>
  readonly expandedAttachments: ReadonlyArray<string>
  readonly onClose: Msg
  readonly onToggleAttachment: (attachmentKey: string) => Msg
}

const formatTime = (timestampMs: number): string => {
  const d = new Date(timestampMs)
  const hh = String(d.getHours()).padStart(2, "0")
  const mm = String(d.getMinutes()).padStart(2, "0")
  return `${hh}:${mm}`
}

/**
 * Dual-layout transcript view:
 * - iPhone: frosted dark bottom sheet with grabber handle
 * - macOS: right slide-over drawer
 * Renders spoken turns and collapsible "Not spoken" diff/paths/code attachments.
 */
export const TranscriptPanel = <Msg>(h: Native.H<Msg>, props: TranscriptPanelProps<Msg>) => {
  if (!props.open) return null

  const { isMac } = props

  return h.view
    .prop("testID", isMac ? "mac-transcript-drawer" : "phone-transcript-sheet")
    .style(
      isMac
        ? {
          position: "absolute",
          top: 0,
          right: 0,
          bottom: 0,
          width: Nocturne.layout.macDrawerWidth,
          zIndex: 35,
          backgroundColor: Nocturne.colors.surface,
          borderLeftWidth: 1,
          borderLeftColor: Nocturne.colors.hair,
          overflow: "hidden"
        }
        : {
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: "82%",
          zIndex: 35,
          backgroundColor: Nocturne.colors.surface,
          borderTopWidth: 1,
          borderTopColor: Nocturne.colors.hairStrong,
          borderTopLeftRadius: Nocturne.radii.sheet,
          borderTopRightRadius: Nocturne.radii.sheet,
          overflow: "hidden"
        }
    )
    .children(
      GlassBackdrop(h, "sheet"),
      !isMac &&
        h.view.style({
          width: 38,
          height: 4,
          borderRadius: 3,
          backgroundColor: "rgba(255, 255, 255, 0.22)",
          alignSelf: "center",
          marginTop: 9
        }),
      h.view
        .style({
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 20,
          paddingTop: 12,
          paddingBottom: 10,
          borderBottomWidth: 1,
          borderBottomColor: "rgba(255, 255, 255, 0.06)"
        })
        .children(
          h.text
            .style({
              color: Nocturne.colors.ink,
              fontSize: 16,
              fontWeight: "600"
            })
            .children("Transcript"),
          Pressable(h, {
            onPress: props.onClose,
            props: { pressedStyle: { backgroundColor: Nocturne.colors.glass2 }, hitSlop: 8 }
          })
            .prop("testID", "transcript-close")
            .prop("role", "button")
            .style({
              backgroundColor: Nocturne.colors.glass,
              borderWidth: 1,
              borderColor: Nocturne.colors.hair,
              borderRadius: Nocturne.radii.pill,
              paddingHorizontal: 13,
              paddingVertical: 5
            })
            .children(
              h.text
                .style({
                  color: Nocturne.colors.ink,
                  fontSize: 12.5,
                  fontWeight: "500"
                })
                .children(isMac ? "Close" : "Done")
            )
        ),
      h.scroll
        .prop("testID", "transcript-scroll")
        .style({ flex: 1 })
        .contentContainerStyle({
          paddingHorizontal: 18,
          paddingTop: 14,
          paddingBottom: 36,
          gap: 18
        })
        .children(
          ...props.items.map((item) => {
            const time = formatTime(item.timestampMs)

            if (item.speaker === "you") {
              return h.view
                .key(item.id)
                .style({ gap: 5 })
                .children(
                  h.view
                    .style({ flexDirection: "row", justifyContent: "flex-end", gap: 8 })
                    .children(
                      h.text
                        .style({ color: Nocturne.colors.ink2, fontSize: 11.5 })
                        .children("You"),
                      h.text
                        .style({ color: Nocturne.colors.ink3, fontSize: 11.5 })
                        .children(time)
                    ),
                  h.view
                    .style({
                      marginLeft: 40,
                      paddingHorizontal: 13,
                      paddingVertical: 9,
                      borderRadius: 16,
                      borderBottomRightRadius: 4,
                      backgroundColor: "rgba(255, 255, 255, 0.08)",
                      borderWidth: 1,
                      borderColor: "rgba(255, 255, 255, 0.08)"
                    })
                    .children(
                      h.text
                        .style({
                          color: "rgba(244, 244, 250, 0.94)",
                          fontSize: 14,
                          lineHeight: 21
                        })
                        .children(item.text)
                    )
                )
            }

            const env = item.environment ? envTheme(item.environment) : null

            return h.view
              .key(item.id)
              .style({ gap: 6 })
              .children(
                h.view
                  .style({ flexDirection: "row", alignItems: "center", gap: 6 })
                  .children(
                    h.view.style({
                      width: 9,
                      height: 9,
                      borderRadius: env ? env.dotRadius : 999,
                      backgroundColor: item.colorHex
                    }),
                    h.text
                      .prop("numberOfLines", 1)
                      .style({
                        color: Nocturne.colors.ink2,
                        fontSize: 11.5,
                        fontWeight: "600",
                        flexShrink: 1
                      })
                      .children(
                        item.threadTitle
                          ? `${item.agentName} · ${item.threadTitle}`
                          : item.agentName
                      ),
                    env !== null &&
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
                              textTransform: "uppercase"
                            })
                            .children(env.label)
                        ),
                    h.view.style({ flex: 1 }),
                    h.text
                      .style({ color: Nocturne.colors.ink3, fontSize: 11.5 })
                      .children(time)
                  ),
                h.view
                  .style(
                    item.speaker === "agent"
                      ? {
                        borderLeftWidth: 2,
                        borderLeftColor: hexWithAlpha(item.colorHex, 0.78),
                        paddingLeft: 11
                      }
                      : {}
                  )
                  .children(
                    h.text
                      .style({
                        color: "rgba(244, 244, 250, 0.92)",
                        fontSize: 14,
                        lineHeight: 21
                      })
                      .children(item.text)
                  ),
                ...item.attachments.map((att, idx) => {
                  const key = `${item.id}-att-${idx}`
                  const isOpen = props.expandedAttachments.includes(key)
                  return h.view
                    .key(key)
                    .style({
                      marginTop: 4,
                      backgroundColor: Nocturne.colors.codeBg,
                      borderWidth: 1,
                      borderColor: Nocturne.colors.hair,
                      borderRadius: 12,
                      overflow: "hidden"
                    })
                    .children(
                      Pressable(h, {
                        onPress: props.onToggleAttachment(key),
                        props: { pressedStyle: { backgroundColor: Nocturne.colors.glass } }
                      })
                        .prop("testID", `attachment-toggle-${key}`)
                        .prop("role", "button")
                        .style({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 7,
                          paddingHorizontal: 11,
                          paddingVertical: 8
                        })
                        .children(
                          h.text
                            .style({ color: Nocturne.colors.ink3, fontSize: 11 })
                            .children(isOpen ? "▾" : "▸"),
                          h.text
                            .style({
                              color: Nocturne.colors.ink,
                              fontSize: 11.5,
                              fontWeight: "600"
                            })
                            .children("Not spoken"),
                          h.text
                            .prop("numberOfLines", 1)
                            .style({
                              color: Nocturne.colors.ink2,
                              fontSize: 11.5,
                              flexShrink: 1
                            })
                            .children(`· ${att.label}`)
                        ),
                      isOpen &&
                        h.view
                          .prop("testID", `attachment-body-${key}`)
                          .style({
                            paddingHorizontal: 12,
                            paddingTop: 2,
                            paddingBottom: 12
                          })
                          .children(
                            h.text
                              .style({
                                color: Nocturne.colors.codeText,
                                fontSize: 11.5,
                                lineHeight: 17,
                                fontFamily: "Menlo"
                              })
                              .children(att.body)
                          )
                    )
                })
              )
          })
        )
    )
}
