import * as Native from "@effect/ui-native/Native"

/**
 * The phase tokens `SWALivingTangleView` understands. Anything else draws
 * as `idle`; `hearing` looks like `listening`; `offline` is grey and nearly
 * still; `waiting` adds a faint heartbeat in `idle` and `handsfree`.
 */
export type TangleToken =
  | "idle"
  | "listening"
  | "hearing"
  | "handsfree"
  | "thinking"
  | "hostspeaking"
  | "agentspeaking"
  | "waiting"
  | "offline"

export interface LivingTangleProps {
  readonly phase: TangleToken
  readonly colorHex: string
  readonly accentHex: string
  readonly level: number
  readonly breathRate: number
  readonly tightness: number
  readonly sparkRate: number
  readonly twitchiness: number
  readonly writheSpeed: number
  readonly waiting: boolean
}

const SWALivingTangleView = Native.hostedView<LivingTangleProps>("SWALivingTangle")

/**
 * The orb: a native hosted view (`SWALivingTangleView`) that draws the
 * Living Tangle with Core Graphics. It is the screen's one light source and
 * reacts to its phase token, the audio level and the speaker's movement.
 */
export const LivingTangle = <Msg>(
  h: Native.H<Msg>,
  props: LivingTangleProps & { readonly size: number }
) =>
  SWALivingTangleView(h)
    .prop("testID", "living-tangle")
    // The tap surface around it speaks for the screen.
    .prop("accessibilityElementsHidden", true)
    .prop("importantForAccessibility", "no-hide-descendants")
    .props({
      phase: props.phase,
      colorHex: props.colorHex,
      accentHex: props.accentHex,
      level: props.level,
      breathRate: props.breathRate,
      tightness: props.tightness,
      sparkRate: props.sparkRate,
      twitchiness: props.twitchiness,
      writheSpeed: props.writheSpeed,
      waiting: props.waiting
    })
    .style({ width: props.size, height: props.size, pointerEvents: "none" })
