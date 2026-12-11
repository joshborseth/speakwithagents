import { Pressable, SFSymbol } from "@effect/ui-native/kit"
import type * as Native from "@effect/ui-native/Native"
import type { ActionReceipt as ActionReceiptModel } from "@swa/protocol"
import { envTheme, Nocturne } from "../theme/Nocturne.ts"
import { GlassBackdrop } from "./GlassBackdrop.ts"

export interface ActionReceiptBarProps<Msg> {
  readonly receipt: ActionReceiptModel | null
  readonly canExpandMore: boolean
  readonly onRequestMore: Msg
}

/**
 * Quiet 3-second zero-confirmation action receipt pill AND silent-tap "More" chip.
 * Tapping "More" expands the last utterance without opening the microphone.
 */
export const ActionReceiptBar = <Msg>(h: Native.H<Msg>, props: ActionReceiptBarProps<Msg>) => {
  if (props.receipt === null && !props.canExpandMore) return null

  return h.view
    .style({
      alignItems: "center",
      gap: 8,
      paddingHorizontal: 20
    })
    .children(
      props.receipt !== null &&
        (() => {
          const receipt = props.receipt
          const env = envTheme(receipt.environment)
          return h.view
            .prop("testID", "action-receipt")
            .prop("accessibilityLabel", `${receipt.summary}, ${receipt.agentName}`)
            .style({
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderRadius: Nocturne.radii.pill,
              backgroundColor: Nocturne.colors.surfaceElevated,
              borderWidth: 1,
              borderColor: env.line,
              maxWidth: 360,
              overflow: "hidden"
            })
            .children(
              GlassBackdrop(h, "hudWindow"),
              SFSymbol(h, {
                props: {
                  name: "checkmark.circle.fill",
                  size: 14,
                  tint: env.color
                },
                fallback: h.text.style({ color: env.color, fontSize: 12 }).children("✓")
              }),
              h.view
                .style({ flexShrink: 1, gap: 1 })
                .children(
                  h.text
                    .prop("testID", "action-receipt-summary")
                    .prop("numberOfLines", 1)
                    .style({
                      color: Nocturne.colors.ink,
                      fontSize: 12,
                      fontWeight: "600"
                    })
                    .children(`${receipt.summary} · ${receipt.agentName}`),
                  h.text
                    .prop("testID", "action-receipt-heard")
                    .prop("numberOfLines", 1)
                    .style({
                      color: Nocturne.colors.ink2,
                      fontSize: 11
                    })
                    .children(`heard: “${receipt.heardText}”`)
                )
            )
        })(),
      props.canExpandMore &&
        Pressable(h, {
          onPress: props.onRequestMore,
          props: {
            pressedStyle: { backgroundColor: Nocturne.colors.glassActive },
            hitSlop: 8
          }
        })
          .prop("testID", "more-chip")
          .prop("role", "button")
          .prop("accessibilityLabel", "More detail without opening mic")
          .style({
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 13,
            paddingVertical: 6,
            borderRadius: Nocturne.radii.pill,
            backgroundColor: Nocturne.colors.glass,
            borderWidth: 1,
            borderColor: Nocturne.colors.hairStrong
          })
          .children(
            SFSymbol(h, {
              props: {
                name: "text.append",
                size: 12,
                tint: Nocturne.colors.ink2
              },
              fallback: h.text.style({ color: Nocturne.colors.ink2, fontSize: 11 }).children("＋")
            }),
            h.text
              .style({
                color: Nocturne.colors.ink,
                fontSize: 12,
                fontWeight: "600"
              })
              .children("More")
          )
    )
}
