import * as Native from "@effect/ui-native/Native"
import type { VoicePhase } from "@swa/protocol"

export interface LivingTangleProps {
  readonly phase: VoicePhase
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
 * Nocturne Living Tangle native GPU/Metal/CoreAnimation hosted view.
 * Renders the dense writhing nerve-fiber creature that reacts to voice phase,
 * audio level, and per-agent MovementSignature.
 */
export const LivingTangle = <Msg>(
  h: Native.H<Msg>,
  props: LivingTangleProps & {
    readonly size: number
  }
) =>
  SWALivingTangleView(h)
    .prop("testID", "living-tangle")
    .prop("accessibilityLabel", `Living tangle ${props.phase}`)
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
    .style({
      width: props.size,
      height: props.size
    })
