import { Pressable, SFSymbol } from "@effect/ui-native/kit"
import type * as Native from "@effect/ui-native/Native"
import type { VoicePhase } from "@swa/protocol"
import { Nocturne, talkButtonLabel } from "../theme/Nocturne.ts"
import { GlassBackdrop } from "./GlassBackdrop.ts"

export interface ControlDockProps<Msg> {
  readonly phase: VoicePhase
  readonly handsFree: boolean
  readonly transcriptOpen: boolean
  readonly isMac: boolean
  readonly onPressTalkIn: Msg
  readonly onPressTalkOut: Msg
  readonly onToggleHandsFree: Msg
  readonly onToggleTranscript: Msg
}

/**
 * Unified floating Nocturne glass control dock:
 * Hands-free toggle | Hold-to-talk / Hold-to-interrupt / Mic open pill | Transcript toggle.
 */
export const ControlDock = <Msg>(h: Native.H<Msg>, props: ControlDockProps<Msg>) => {
  const label = talkButtonLabel(props.phase)
  const isListening = props.phase === "Listening"
  const isHandsFree = props.phase === "HandsFree"
  const isOffline = props.phase === "Offline"

  const talkBg = isOffline
    ? "rgba(255, 255, 255, 0.08)"
    : isHandsFree
    ? "rgba(255, 255, 255, 0.10)"
    : Nocturne.colors.ink
  const talkFg = isOffline
    ? Nocturne.colors.ink3
    : isHandsFree
    ? Nocturne.colors.ink
    : Nocturne.colors.inkOnLight

  return h.view
    .style({ alignItems: "center", zIndex: 10 })
    .children(
      h.view
        .prop("testID", "control-dock")
        .style({
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          padding: 7,
          borderRadius: Nocturne.radii.pill,
          backgroundColor: Nocturne.colors.dock,
          borderWidth: 1,
          borderColor: Nocturne.colors.hair,
          overflow: "hidden"
        })
        .children(
          GlassBackdrop(h, "hudWindow"),
          Pressable(h, {
            onPress: props.onToggleHandsFree,
            props: {
              disabled: isOffline,
              pressedStyle: { opacity: 0.75 },
              hitSlop: 8
            }
          })
            .prop("testID", "hands-free-toggle")
            .prop("role", "button")
            .prop("accessibilityLabel", "Hands-free")
            .prop("accessibilityState", { selected: props.handsFree, disabled: isOffline })
            .style({
              width: 48,
              height: 48,
              borderRadius: Nocturne.radii.pill,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: props.handsFree ? Nocturne.colors.ink : "rgba(255, 255, 255, 0.04)"
            })
            .children(
              SFSymbol(h, {
                props: {
                  name: "waveform",
                  size: 18,
                  weight: "medium",
                  tint: props.handsFree ? Nocturne.colors.inkOnLight : Nocturne.colors.ink2
                },
                fallback: h.text
                  .style({
                    color: props.handsFree ? Nocturne.colors.inkOnLight : Nocturne.colors.ink2,
                    fontSize: 15
                  })
                  .children("≋")
              })
            ),
          Pressable(h, {
            onPressIn: props.onPressTalkIn,
            onPressOut: props.onPressTalkOut,
            props: {
              disabled: isOffline,
              pressedStyle: { transform: [{ scale: 0.96 }] },
              hitSlop: 10
            }
          })
            .prop("testID", "talk-button")
            .prop("role", "button")
            .prop("accessibilityLabel", label)
            .prop("accessibilityState", { disabled: isOffline, busy: isListening })
            .style({
              height: 48,
              minWidth: props.isMac ? 224 : 182,
              paddingHorizontal: 22,
              borderRadius: Nocturne.radii.pill,
              backgroundColor: talkBg,
              borderWidth: isHandsFree ? 1 : 0,
              borderColor: isHandsFree ? "rgba(255, 255, 255, 0.32)" : "transparent",
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 9,
              transform: [{ scale: isListening ? 0.96 : 1 }]
            })
            .children(
              !props.isMac &&
                SFSymbol(h, {
                  props: {
                    name: isListening ? "mic.fill" : "mic",
                    size: 16,
                    weight: "semibold",
                    tint: talkFg
                  },
                  fallback: h.text.style({ color: talkFg, fontSize: 14 }).children("●")
                }),
              h.text
                .prop("testID", "talk-button-label")
                .style({
                  color: talkFg,
                  fontSize: 14,
                  fontWeight: "600"
                })
                .children(label),
              props.isMac &&
                h.view
                  .prop("testID", "mac-hotkey-hint")
                  .style({
                    paddingHorizontal: 7,
                    paddingVertical: 3,
                    borderRadius: 6,
                    backgroundColor: isHandsFree || isOffline
                      ? "rgba(255, 255, 255, 0.08)"
                      : "rgba(0, 0, 0, 0.10)",
                    borderWidth: 1,
                    borderColor: isHandsFree || isOffline
                      ? "rgba(255, 255, 255, 0.16)"
                      : "rgba(0, 0, 0, 0.14)"
                  })
                  .children(
                    h.text
                      .style({
                        color: talkFg,
                        fontSize: 11,
                        fontWeight: "600"
                      })
                      .children("⌥ Space")
                  )
            ),
          Pressable(h, {
            onPress: props.onToggleTranscript,
            props: {
              pressedStyle: { opacity: 0.75 },
              hitSlop: 8
            }
          })
            .prop("testID", "transcript-toggle")
            .prop("role", "button")
            .prop("accessibilityLabel", "Transcript")
            .prop("accessibilityState", { selected: props.transcriptOpen })
            .style({
              width: 48,
              height: 48,
              borderRadius: Nocturne.radii.pill,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: props.transcriptOpen
                ? Nocturne.colors.ink
                : "rgba(255, 255, 255, 0.04)"
            })
            .children(
              SFSymbol(h, {
                props: {
                  name: "text.alignleft",
                  size: 17,
                  weight: "medium",
                  tint: props.transcriptOpen ? Nocturne.colors.inkOnLight : Nocturne.colors.ink2
                },
                fallback: h.text
                  .style({
                    color: props.transcriptOpen ? Nocturne.colors.inkOnLight : Nocturne.colors.ink2,
                    fontSize: 15
                  })
                  .children("≡")
              })
            )
        )
    )
}
