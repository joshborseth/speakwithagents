import { Animation, Pan, Pressable } from "@effect/ui-native/kit"
import type * as Native from "@effect/ui-native/Native"
import { easeOut, Nocturne } from "../theme/Nocturne.ts"
import { LivingTangle, type LivingTangleProps } from "./LivingTangle.ts"
import type { Line, Roster } from "./Presence.ts"

export interface StageProps<Msg> {
  readonly isMac: boolean
  readonly orb: LivingTangleProps
  /** The line under the orb, or null for none. */
  readonly line: Line | null
  /** True while the line fades out before it goes. */
  readonly lineLeaving: boolean
  /** The gesture hint, or null once it has gone. */
  readonly hint: string | null
  readonly hintLeaving: boolean
  readonly roster: Roster
  readonly reduceMotion: boolean
  /** The phase name, hidden, for tests and the end-to-end driver. */
  readonly phaseRaw: string
  readonly surfaceLabel: string
  readonly surfaceValue: string
  /** Where a swipe up must start (points from the top) to open the transcript: the lower half. */
  readonly swipeFromY: number
  readonly onTap: Msg
  readonly onHold: Msg
  readonly onSwipeUp: Msg
  readonly onAccessibilityAction: (name: string) => Msg | undefined
}

const fade = (visible: boolean, reduceMotion: boolean) =>
  Animation.style(
    { opacity: visible ? 1 : 0 },
    reduceMotion
      ? Animation.immediate
      : Animation.timing({
        duration: visible ? Nocturne.motion.fadeInMs : Nocturne.motion.fadeOutMs,
        easing: easeOut
      }),
    { opacity: 0 }
  )

const renderLine = <Msg>(h: Native.H<Msg>, props: StageProps<Msg>, line: Line) =>
  h.view
    .key(line.key)
    .prop("testID", "line")
    .style({ alignItems: "center", gap: 8, width: "100%", maxWidth: Nocturne.layout.captionMaxWidth })
    .pipe(fade(!props.lineLeaving, props.reduceMotion))
    .children(
      line.label !== null &&
        h.text
          .prop("testID", "speaker-name")
          .prop("numberOfLines", 1)
          .style({ ...Nocturne.type.label, color: Nocturne.colors.ink35 })
          .children(line.label),
      line.status
        ? h.text
          .prop("testID", "status-line")
          .prop("numberOfLines", 1)
          .style({ ...Nocturne.type.caption, color: line.color, textAlign: "center" })
          .children(line.text)
        : h.text
          .prop("testID", "live-caption")
          .prop("numberOfLines", 2)
          .prop("accessibilityLiveRegion", "polite")
          .style({ ...Nocturne.type.caption, color: line.color, textAlign: "center" })
          .children(line.text),
      line.detail !== null &&
        h.text
          .prop("testID", "status-detail")
          .prop("numberOfLines", 2)
          .style({ ...Nocturne.type.hint, color: Nocturne.colors.ink35, textAlign: "center" })
          .children(line.detail)
    )

const renderRoster = <Msg>(h: Native.H<Msg>, roster: Roster) =>
  h.view
    .prop("testID", "agent-roster")
    .style({
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "center",
      alignItems: "center",
      columnGap: 18,
      rowGap: 8,
      // Two rows at most: the cap keeps it there, the height makes sure.
      maxHeight: 44,
      overflow: "hidden",
      paddingHorizontal: 28,
      paddingTop: 8,
      paddingBottom: 16
    })
    .children(
      ...roster.entries.map((entry) =>
        h.view
          .key(entry.id)
          .prop("testID", `roster-agent-${entry.personaId}`)
          .style({ flexDirection: "row", alignItems: "center", gap: 6 })
          .children(
            h.view.style({ width: 6, height: 6, borderRadius: 3, backgroundColor: entry.dotHex }),
            h.text
              .prop("testID", `roster-name-${entry.personaId}`)
              .prop("numberOfLines", 1)
              .style({ ...Nocturne.type.roster, color: entry.textHex })
              .children(entry.name)
          )
      ),
      roster.more > 0 &&
        h.text
          .key("more")
          .prop("testID", "roster-more")
          .style({ ...Nocturne.type.roster, color: Nocturne.colors.ink35 })
          .children(`+${roster.more}`)
    )

/**
 * The main screen: the orb slightly above centre, one line under it, an
 * optional hint, and the fleet in one quiet row at the bottom. The whole
 * screen is the only control: tap to mute or unmute, hold for settings,
 * and on iPhone swipe up from the lower half for the transcript.
 */
export const Stage = <Msg>(h: Native.H<Msg>, props: StageProps<Msg>) => {
  const swipe = Pan(h, {
    onEnd: (g) => g.dy < -Nocturne.layout.swipeDistance && g.y0 >= props.swipeFromY ? props.onSwipeUp : undefined,
    props: { axis: "y", threshold: 16 }
  })
  const surface = Pressable(h, {
    element: props.isMac ? h.view : swipe,
    onPress: props.onTap,
    onLongPress: props.onHold,
    props: { delayLongPress: Nocturne.motion.longPressMs }
  })

  return surface
    .prop("testID", "mute-surface")
    .prop("accessible", true)
    .prop("role", "button")
    .prop("accessibilityLabel", props.surfaceLabel)
    .prop("accessibilityValue", { text: props.surfaceValue })
    .prop(
      "accessibilityHint",
      props.isMac ? "Hold for settings." : "Hold for settings. Swipe up for history."
    )
    .prop("accessibilityActions", [
      { name: "activate" },
      { name: "settings", label: "Settings" },
      { name: "history", label: "History" }
    ])
    .on("accessibilityAction", ({ actionName }) => props.onAccessibilityAction(actionName))
    .style({ flex: 1, alignItems: "center", backgroundColor: Nocturne.colors.canvas })
    .children(
      h.text
        .prop("testID", "phase-raw")
        .prop("accessibilityElementsHidden", true)
        .prop("importantForAccessibility", "no")
        .style({ position: "absolute", width: 1, height: 1, opacity: 0 })
        .children(props.phaseRaw),
      // Above the orb a little less room than below it, so it sits just over centre.
      h.view.style({ flex: 0.8 }),
      LivingTangle(h, { ...props.orb, size: Nocturne.layout.orbSize }),
      h.view
        .style({
          height: Nocturne.layout.lineBlockHeight,
          width: "100%",
          alignItems: "center",
          paddingTop: 18,
          paddingHorizontal: 28,
          gap: 14
        })
        .children(
          props.line !== null && renderLine(h, props, props.line),
          props.hint !== null &&
            h.text
              .key("hint")
              .prop("testID", "gesture-hint")
              .prop("numberOfLines", 1)
              .style({ ...Nocturne.type.hint, color: Nocturne.colors.ink35, textAlign: "center" })
              .pipe(fade(!props.hintLeaving, props.reduceMotion))
              .children(props.hint)
        ),
      h.view.style({ flex: 1 }),
      renderRoster(h, props.roster)
    )
}
