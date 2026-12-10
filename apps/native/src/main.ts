// Entry module: registers the SpeakWithAgents Effect UI Native app on iOS and macOS. No React.
import "@effect/ui-native/networking"
import { AppState } from "@effect/ui-native/kit"
import * as NativeApp from "@effect/ui-native/NativeApp"
import { Layer } from "effect"
import { DispatchVoiceAction, Home } from "./App.ts"
import { VoiceSession } from "./machine/VoiceMachine.ts"
import { AudioBridge } from "./services/AudioBridge.ts"
import { FeedbackService } from "./services/FeedbackService.ts"
import { GatewayClient, type GatewayConfig } from "./services/GatewayClient.ts"
import { GlobalHotkeyService } from "./services/GlobalHotkeyService.ts"
import { LiveActivityService } from "./services/LiveActivityService.ts"

interface RuntimeLaunchConfig {
  readonly __SWA_GATEWAY__?: GatewayConfig | undefined
}

const gatewayConfig = (globalThis as unknown as RuntimeLaunchConfig).__SWA_GATEWAY__
const hasConfiguredGateway = Boolean(gatewayConfig?.personalUrl || gatewayConfig?.workUrl)

const platformServices = Layer.mergeAll(
  AudioBridge.layerNative,
  FeedbackService.layerNative,
  LiveActivityService.layerNative,
  GlobalHotkeyService.layerNative,
  hasConfiguredGateway && gatewayConfig
    ? GatewayClient.layerLive(gatewayConfig)
    : GatewayClient.layerFake
)

const sessionLayer = (
  hasConfiguredGateway ? VoiceSession.layerLive : VoiceSession.layerDemo
).pipe(Layer.provideMerge(platformServices))

const appServices = Layer.mergeAll(
  DispatchVoiceAction.layer.pipe(Layer.provideMerge(sessionLayer)),
  AppState.layerVisibility
)

NativeApp.register(NativeApp.mount(Home, {}).pipe(Layer.provide(appServices)))
