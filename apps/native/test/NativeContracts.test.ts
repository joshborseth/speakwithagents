import * as Native from "@effect/ui-native/Native"
import { describe, expect, it } from "@effect/vitest"
import { AudioChunk } from "@swa/protocol"
import { Effect, Fiber, Layer, Stream } from "effect"
import { AudioBridge } from "../src/services/AudioBridge.ts"
import { GatewaySettingsStore } from "../src/services/GatewaySettingsStore.ts"
import { GlobalHotkeyService, HotkeyEvent, type MenuBarPayload } from "../src/services/GlobalHotkeyService.ts"
import { type LiveActivityPayload, LiveActivityService, toNativeLiveActivity } from "../src/services/LiveActivityService.ts"

/**
 * A stand-in for the native side: modules whose methods record their calls
 * (and may return a value or a promise), plus events the test emits.
 */
const makeDevice = (modules: Record<string, Record<string, (...args: Array<any>) => unknown>>) => {
  const calls: Array<{ readonly module: string; readonly method: string; readonly args: Array<unknown> }> = []
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const recorded = Object.fromEntries(
    Object.entries(modules).map(([name, methods]) => [
      name,
      Object.fromEntries(
        Object.entries(methods).map(([method, fn]) => [method, (...args: Array<unknown>) => {
          calls.push({ module: name, method, args })
          return fn(...args)
        }])
      )
    ])
  )
  const device: Native.Device = {
    os: "ios",
    on: (event, listener) => {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => set.delete(listener)
    },
    module: (name) => recorded[name],
    blur: () => {},
    color: (c) => c
  }
  return {
    layer: Layer.succeed(Native.Device, device),
    calls,
    emit: (event: string, payload: unknown) => listeners.get(event)?.forEach((l) => l(payload))
  }
}

const noop = () => undefined

describe("SWAGatewaySettings contract", () => {
  it.effect("decodes load(), including the -swa.demo flag, and saves empty strings for unset URLs", () =>
    Effect.gen(function*() {
      let loadResult: unknown = { personalUrl: "wss://a.example/rpc?token=t", workUrl: null, storage: "keychain", demo: true }
      const native = makeDevice({
        SWAGatewaySettings: {
          load: () => Promise.resolve(loadResult),
          save: () => Promise.resolve({ storage: "keychain" }),
          clear: () => Promise.resolve(null)
        }
      })
      yield* Effect.gen(function*() {
        const store = yield* GatewaySettingsStore
        expect(yield* store.load).toEqual({
          personalUrl: "wss://a.example/rpc?token=t",
          workUrl: null,
          storage: "keychain",
          demo: true,
          e2e: null
        })
        // Launched for the end-to-end test (-swa.e2e.gatewayUrl, -swa.e2e.micClip).
        loadResult = { storage: "keychain", e2e: { gatewayUrl: "ws://127.0.0.1:9/rpc?token=t", talk: true } }
        expect((yield* store.load).e2e).toEqual({ gatewayUrl: "ws://127.0.0.1:9/rpc?token=t", talk: true })
        loadResult = { storage: "keychain", e2e: { gatewayUrl: "ws://127.0.0.1:9/rpc?token=t" } }
        expect((yield* store.load).e2e).toEqual({ gatewayUrl: "ws://127.0.0.1:9/rpc?token=t", talk: false })
        // Older Swift builds send no `demo` key.
        loadResult = { personalUrl: "", storage: "memory" }
        const older = yield* store.load
        expect(older.demo).toBe(false)
        expect(older.personalUrl).toBeNull()

        expect(yield* store.save({ personalUrl: null, workUrl: "wss://w.example/rpc?token=x" })).toBe("keychain")
        expect(native.calls.at(-1)).toEqual({
          module: "SWAGatewaySettings",
          method: "save",
          args: [{ personalUrl: "", workUrl: "wss://w.example/rpc?token=x" }]
        })
      }).pipe(Effect.provide(GatewaySettingsStore.layerNative.pipe(Layer.provide(native.layer))))
    }))
})

describe("SWAAudioBridge contract", () => {
  it.effect("startCapture surfaces a denied microphone as a coded error", () =>
    Effect.gen(function*() {
      const native = makeDevice({
        SWAAudioBridge: {
          startCapture: () =>
            Promise.reject(Object.assign(new Error("Microphone permission denied"), { code: "MIC_PERMISSION_DENIED" })),
          stopCapture: () => Promise.resolve(null)
        }
      })
      yield* Effect.gen(function*() {
        const audio = yield* AudioBridge
        const error = yield* Effect.flip(audio.startCapture)
        expect(error.code).toBe("MIC_PERMISSION_DENIED")
        expect(error.message).toBe("Microphone permission denied")
      }).pipe(Effect.provide(AudioBridge.layerNative.pipe(Layer.provide(native.layer))))
    }))

  it.effect("decodes SWAAudioChunk events (base64 PCM, final chunk) and drops malformed ones", () =>
    Effect.gen(function*() {
      const native = makeDevice({
        SWAAudioBridge: { addListener: noop, removeListeners: noop, playPcmChunk: noop, stopPlayback: noop }
      })
      yield* Effect.gen(function*() {
        const audio = yield* AudioBridge
        const fiber = yield* audio.pcmChunks.pipe(Stream.take(2), Stream.runCollect, Effect.forkChild)
        yield* Effect.yieldNow
        expect(native.calls.some((c) => c.method === "addListener" && c.args[0] === "SWAAudioChunk")).toBe(true)
        native.emit("SWAAudioChunk", { seq: 1, pcm16Base64: "AQID/w==", sampleRate: 16_000, final: false, level: 0.5, rms: 0.12 })
        native.emit("SWAAudioChunk", { seq: "bad" })
        native.emit("SWAAudioChunk", { seq: 2, pcm16Base64: "", sampleRate: 16_000, final: true, level: 0, rms: 0 })
        const chunks = yield* Fiber.join(fiber)
        expect(chunks.map(({ chunk: c, rms }) => [c.seq, Array.from(c.pcm16), c.sampleRate, c.final, rms])).toEqual([
          [1, [1, 2, 3, 255], 16_000, false, 0.12],
          [2, [], 16_000, true, 0]
        ])
        expect(native.calls.some((c) => c.method === "removeListeners")).toBe(true)

        yield* audio.playPcmChunk(new AudioChunk({ seq: 0, pcm16: new Uint8Array([1, 2, 3, 255]), sampleRate: 24_000, final: false }))
        expect(native.calls.at(-1)).toEqual({ module: "SWAAudioBridge", method: "playPcmChunk", args: ["AQID/w==", 24_000] })
      }).pipe(Effect.provide(AudioBridge.layerNative.pipe(Layer.provide(native.layer))))
    }))
})

describe("SWAAudioBridge playback and capture results", () => {
  it.effect("SWAPlaybackEnded: drained / interrupted / deviceChanged end playback; stopped does not", () =>
    Effect.gen(function*() {
      const native = makeDevice({ SWAAudioBridge: { addListener: noop, removeListeners: noop } })
      yield* Effect.gen(function*() {
        const audio = yield* AudioBridge
        const fiber = yield* audio.playbackEnded.pipe(Stream.take(3), Stream.runCollect, Effect.forkChild)
        yield* Effect.yieldNow
        native.emit("SWAPlaybackEnded", { reason: "stopped" })
        native.emit("SWAPlaybackEnded", { reason: "drained" })
        native.emit("swaAudioState", { playing: false })
        native.emit("SWAPlaybackEnded", { reason: "bogus" })
        native.emit("SWAPlaybackEnded", { reason: "interrupted" })
        native.emit("SWAPlaybackEnded", { reason: "deviceChanged" })
        expect(Array.from(yield* Fiber.join(fiber))).toEqual(["drained", "interrupted", "deviceChanged"])
      }).pipe(Effect.provide(AudioBridge.layerNative.pipe(Layer.provide(native.layer))))
    }))

  it.effect("startCapture: a cancelled start is not a running capture", () =>
    Effect.gen(function*() {
      let result: unknown = { sampleRate: 16_000, channels: 1, format: "pcm_s16le" }
      const native = makeDevice({ SWAAudioBridge: { startCapture: () => Promise.resolve(result) } })
      yield* Effect.gen(function*() {
        const audio = yield* AudioBridge
        yield* audio.startCapture
        result = { sampleRate: 16_000, channels: 1, format: "pcm_s16le", cancelled: true }
        expect((yield* Effect.flip(audio.startCapture)).code).toBe("CANCELLED")
      }).pipe(Effect.provide(AudioBridge.layerNative.pipe(Layer.provide(native.layer))))
    }))
})

describe("SWAMenuBarAndHotkey contract", () => {
  it.effect("decodes hotkey and menu events into the typed union", () =>
    Effect.gen(function*() {
      const native = makeDevice({ SWAMenuBarAndHotkey: { addListener: noop, removeListeners: noop, updateMenuBar: noop } })
      yield* Effect.gen(function*() {
        const hotkey = yield* GlobalHotkeyService
        const fiber = yield* hotkey.hotkeyEvents.pipe(Stream.take(6), Stream.runCollect, Effect.forkChild)
        yield* Effect.yieldNow
        native.emit("SWAHotkeyEvent", { type: "down", hotkey: "option+space", state: "down" })
        native.emit("SWAHotkeyEvent", { type: "unknown" })
        // The release does nothing: the press already toggled mute.
        native.emit("SWAHotkeyEvent", { type: "up" })
        native.emit("SWAHotkeyEvent", { type: "toggleHandsFree", enabled: true })
        native.emit("SWAHotkeyEvent", { type: "toggleHandsFree" })
        native.emit("swaMenuAction", { action: "selectAgent", agentId: "agent-george" })
        native.emit("SWAHotkeyEvent", { type: "openSettings" })
        native.emit("SWAHotkeyEvent", { type: "openTranscript" })
        native.emit("SWAHotkeyEvent", { type: "openWindow" })
        expect(Array.from(yield* Fiber.join(fiber))).toEqual([
          HotkeyEvent.ToggleMute,
          HotkeyEvent.SetLive(true),
          HotkeyEvent.SetLive(null),
          HotkeyEvent.OpenSettings,
          HotkeyEvent.OpenTranscript,
          HotkeyEvent.OpenWindow
        ])
      }).pipe(Effect.provide(GlobalHotkeyService.layerNative.pipe(Layer.provide(native.layer))))
    }))

  it.effect("sends the menu bar only what changed", () =>
    Effect.gen(function*() {
      const native = makeDevice({ SWAMenuBarAndHotkey: { updateMenuBar: noop, openMainWindow: noop } })
      const payload = (handsFree: boolean): MenuBarPayload => ({
        waitingCount: 1,
        status: "Listening",
        colorHex: "#ffffff",
        handsFree,
        waitingAgents: [{ id: "agent-george", name: "George", thread: "Auth", environment: "work", colorHex: "#00ff00" }]
      })
      yield* Effect.gen(function*() {
        const hotkey = yield* GlobalHotkeyService
        yield* hotkey.updateMenuBar(payload(false))
        yield* hotkey.updateMenuBar(payload(false))
        yield* hotkey.updateMenuBar(payload(true))
        expect(native.calls.filter((c) => c.method === "updateMenuBar")).toHaveLength(2)
        // "Nova, show me" on a Mac: the window comes forward through the menu-bar module.
        yield* hotkey.openMainWindow
        expect(native.calls.filter((c) => c.method === "openMainWindow")).toHaveLength(1)
      }).pipe(Effect.provide(GlobalHotkeyService.layerNative.pipe(Layer.provide(native.layer))))
    }))
})

describe("SWALiveActivity contract", () => {
  const payload = (phase: LiveActivityPayload["phase"]): LiveActivityPayload => ({
    phase,
    speakerName: "George",
    threadTitle: "Auth refactor",
    environment: "work",
    colorHex: "#00ff00",
    waitingCount: 1,
    waitingAgentName: "George",
    status: null,
    quiet: false
  })

  it("sends lower-case phase tokens the widget understands", () => {
    const phases = ["Offline", "Muted", "Listening", "Hearing", "Thinking", "HostSpeaking", "AgentSpeaking"] as const
    expect(phases.map((p) => toNativeLiveActivity(payload(p)).phase)).toEqual([
      "offline",
      "muted",
      "listening",
      "hearing",
      "thinking",
      "hostspeaking",
      "agentspeaking"
    ])
    expect(toNativeLiveActivity(payload("Listening"))).toMatchObject({ caption: "George needs you" })
    expect(toNativeLiveActivity(payload("AgentSpeaking"))).toMatchObject({ caption: "Auth refactor" })
  })

  it("shows quiet as its own token, and a resting status line in place of the thread", () => {
    const resting = { ...payload("Muted"), waitingAgentName: null, waitingCount: 0 }
    expect(toNativeLiveActivity({ ...resting, status: "Quiet. Say “Nova”.", quiet: true })).toMatchObject({
      phase: "quiet",
      caption: "Quiet. Say “Nova”."
    })
    expect(toNativeLiveActivity({ ...resting, status: "Reconnecting the microphone…" })).toMatchObject({
      phase: "muted",
      caption: "Reconnecting the microphone…"
    })
  })

  it.effect("skips updates that change nothing (ActivityKit rate-limits them)", () =>
    Effect.gen(function*() {
      const native = makeDevice({ SWALiveActivity: { sync: noop } })
      yield* Effect.gen(function*() {
        const live = yield* LiveActivityService
        yield* live.sync(payload("Listening"))
        yield* live.sync(payload("Listening"))
        yield* live.sync(payload("Muted"))
        expect(native.calls.map((c) => (c.args[0] as { phase: string }).phase)).toEqual(["listening", "muted"])
      }).pipe(Effect.provide(LiveActivityService.layerNative.pipe(Layer.provide(native.layer))))
    }))
})
