// Entry module: registers the SpeakWithAgents Effect UI Native app on iOS and macOS. No React.
import "@effect/ui-native/networking"
import { AppState } from "@effect/ui-native/kit"
import * as NativeApp from "@effect/ui-native/NativeApp"
import { Layer } from "effect"
import { ApplyGatewaySettings, DispatchVoiceAction, Home, ReadPasteboard } from "./App.ts"
import { VoiceSession } from "./machine/VoiceMachine.ts"
import { AudioBridge } from "./services/AudioBridge.ts"
import { E2EDriverLive, E2EReporter, PlaybackProbe } from "./services/E2EDriver.ts"
import { FeedbackService } from "./services/FeedbackService.ts"
import { GatewayClient } from "./services/GatewayClient.ts"
import { GatewaySettings } from "./services/GatewaySettings.ts"
import { GatewaySettingsStore, Pasteboard } from "./services/GatewaySettingsStore.ts"
import { GlobalHotkeyService } from "./services/GlobalHotkeyService.ts"
import { LiveActivityService } from "./services/LiveActivityService.ts"
import { SpeechHistory, SpeechLogSource } from "./services/SpeechHistory.ts"

// The gateway client starts unconnected. GatewaySettings reads the saved URLs
// from the Keychain, then connects (live), or leaves the settings screen up
// with the demo option when nothing is saved. Launched for the end-to-end test
// (`-swa.e2e.gatewayUrl`), it connects to that gateway instead and E2EDriverLive
// drives one voice turn; otherwise the driver does nothing.
const platformServices = Layer.mergeAll(
  PlaybackProbe.wrap(AudioBridge.layerNative),
  E2EReporter.layerNative,
  FeedbackService.layerNative,
  LiveActivityService.layerNative,
  GlobalHotkeyService.layerNative,
  GatewayClient.layerLive(),
  GatewaySettingsStore.layerNative,
  Pasteboard.layerNative
)

const sessionLayer = VoiceSession.layer.pipe(Layer.provideMerge(platformServices))

// Transcript history from each connected gateway: its /eventlog where this engine
// has WebCrypto, ListSpeechHistory on every (re)connect where it doesn't (Hermes).
const historyLayer = VoiceSession.historyBridge.pipe(
  Layer.provide(SpeechHistory.layer().pipe(Layer.provide(SpeechLogSource.layerAuto()))),
  Layer.provideMerge(sessionLayer)
)

const settingsLayer = GatewaySettings.layer.pipe(Layer.provideMerge(historyLayer))

const appServices = Layer.mergeAll(
  DispatchVoiceAction.layer,
  ApplyGatewaySettings.layer,
  ReadPasteboard.layer,
  E2EDriverLive
).pipe(
  Layer.provideMerge(settingsLayer),
  Layer.merge(AppState.layerVisibility)
)

NativeApp.register(NativeApp.mount(Home, {}).pipe(Layer.provide(appServices)))
