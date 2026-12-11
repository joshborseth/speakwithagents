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

/** The props `SWALivingTangleView.registeredProps` lists; `phase` is the native token, not the `VoicePhase`. */
type NativeTangleProps = Omit<LivingTangleProps, "phase"> & { readonly phase: string }

const SWALivingTangleView = Native.hostedView<NativeTangleProps>("SWALivingTangle")

/**
 * The Nocturne Living Tangle: a native hosted view (`SWALivingTangleView`)
 * that draws with Core Graphics in `draw(_:)`. It renders the writhing
 * nerve-fiber creature that reacts to voice phase, audio level and the
 * speaking agent's MovementSignature.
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
      // The Swift view switches on "listening", "thinking", "speaking", "handsfree", "waiting", "offline".
      // The view tells Host from agent speech: `hostspeaking`, `agentspeaking`, `idle`, ...
      phase: props.phase.toLowerCase(),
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
