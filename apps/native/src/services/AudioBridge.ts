import * as Native from "@effect/ui-native/Native"
import { AudioChunk } from "@swa/protocol"
import { Context, Effect, Layer, PubSub, Queue, Ref, Stream } from "effect"

export interface AudioBridgeState {
  readonly captureStarted: number
  readonly captureStopped: number
  readonly playbackStopped: number
  readonly playedChunks: ReadonlyArray<{
    readonly seq: number
    readonly sampleRate: number
    readonly byteLength: number
  }>
}

export interface AudioBridgeFakeHandle {
  readonly layer: Layer.Layer<AudioBridge>
  readonly state: Effect.Effect<AudioBridgeState>
  readonly emitLevel: (level: number) => Effect.Effect<void>
  readonly emitChunk: (chunk: AudioChunk) => Effect.Effect<void>
  readonly reset: Effect.Effect<void>
}

const uint8ArrayToBase64 = (bytes: Uint8Array): string => {
  let binary = ""
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return typeof globalThis.btoa === "function" ? globalThis.btoa(binary) : binary
}

const base64ToUint8Array = (b64: string): Uint8Array => {
  if (typeof globalThis.atob !== "function") {
    return new Uint8Array(0)
  }
  const binary = globalThis.atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

/**
 * Native microphone capture, level metering, and streaming PCM audio playback.
 * Wraps the Swift `SWAAudioBridge` module through `@effect/ui-native`'s `Native.Device`.
 */
export class AudioBridge extends Context.Service<AudioBridge, {
  readonly startCapture: Effect.Effect<void>
  readonly stopCapture: Effect.Effect<void>
  readonly playPcmChunk: (chunk: AudioChunk) => Effect.Effect<void>
  readonly stopPlayback: Effect.Effect<void>
  readonly levels: Stream.Stream<number>
  readonly pcmChunks: Stream.Stream<AudioChunk>
}>()("swa/AudioBridge") {
  static readonly makeFake = (): Effect.Effect<AudioBridgeFakeHandle> =>
    Effect.gen(function*() {
      const initial: AudioBridgeState = {
        captureStarted: 0,
        captureStopped: 0,
        playbackStopped: 0,
        playedChunks: []
      }
      const stateRef = yield* Ref.make<AudioBridgeState>(initial)
      const levelPubSub = yield* PubSub.sliding<number>(16)
      const chunkPubSub = yield* PubSub.unbounded<AudioChunk>()

      const service: Context.Service.Shape<typeof AudioBridge> = {
        startCapture: Ref.update(stateRef, (s) => ({
          ...s,
          captureStarted: s.captureStarted + 1
        })),
        stopCapture: Ref.update(stateRef, (s) => ({
          ...s,
          captureStopped: s.captureStopped + 1
        })),
        playPcmChunk: (chunk) =>
          Ref.update(stateRef, (s) => ({
            ...s,
            playedChunks: [
              ...s.playedChunks,
              {
                seq: chunk.seq,
                sampleRate: chunk.sampleRate,
                byteLength: chunk.pcm16.byteLength
              }
            ]
          })),
        stopPlayback: Ref.update(stateRef, (s) => ({
          ...s,
          playbackStopped: s.playbackStopped + 1
        })),
        levels: Stream.merge(
          Stream.fromPubSub(levelPubSub),
          Stream.tick("60 millis").pipe(
            Stream.mapAccum(() => 0, (t) => [t + 1, [Math.round(((Math.sin(t / 5) + 1) / 2) * 100) / 100]] as const)
          )
        ),
        pcmChunks: Stream.fromPubSub(chunkPubSub)
      }

      return {
        layer: Layer.succeed(AudioBridge, service),
        state: Ref.get(stateRef),
        emitLevel: (level) => PubSub.publish(levelPubSub, level).pipe(Effect.asVoid),
        emitChunk: (chunk) => PubSub.publish(chunkPubSub, chunk).pipe(Effect.asVoid),
        reset: Ref.set(stateRef, initial)
      }
    })

  static readonly layerFake: Layer.Layer<AudioBridge> = Layer.unwrap(
    Effect.map(AudioBridge.makeFake(), (handle) => handle.layer)
  )

  static readonly layerNative: Layer.Layer<AudioBridge> = Layer.effect(
    AudioBridge,
    Effect.gen(function*() {
      const device = yield* Native.Device
      const getModule = () => device.module("SWAAudioBridge")

      return {
        startCapture: Effect.sync(() => {
          getModule()?.startCapture?.()
        }),
        stopCapture: Effect.sync(() => {
          getModule()?.stopCapture?.()
        }),
        playPcmChunk: (chunk) =>
          Effect.sync(() => {
            getModule()?.playPcmChunk?.(uint8ArrayToBase64(chunk.pcm16), chunk.sampleRate)
          }),
        stopPlayback: Effect.sync(() => {
          getModule()?.stopPlayback?.()
        }),
        levels: Stream.callback<number>(
          (queue) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                const mod = getModule()
                mod?.addListener?.("SWAAudioLevel")
                const off = device.on("SWAAudioLevel", (payload: { readonly level?: number }) => {
                  if (typeof payload?.level === "number") {
                    Queue.offerUnsafe(queue, Math.max(0, Math.min(1, payload.level)))
                  }
                })
                return { mod, off }
              }),
              ({ mod, off }) =>
                Effect.sync(() => {
                  off()
                  mod?.removeListeners?.(1)
                })
            ),
          { bufferSize: 4, strategy: "sliding" }
        ),
        pcmChunks: Stream.callback<AudioChunk>(
          (queue) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                const mod = getModule()
                mod?.addListener?.("SWAAudioChunk")
                const off = device.on(
                  "SWAAudioChunk",
                  (payload: {
                    readonly seq?: number
                    readonly pcm16Base64?: string
                    readonly sampleRate?: number
                    readonly final?: boolean
                  }) => {
                    if (typeof payload?.pcm16Base64 === "string") {
                      Queue.offerUnsafe(
                        queue,
                        new AudioChunk({
                          seq: payload.seq ?? 0,
                          pcm16: base64ToUint8Array(payload.pcm16Base64),
                          sampleRate: payload.sampleRate ?? 16000,
                          final: payload.final ?? false
                        })
                      )
                    }
                  }
                )
                return { mod, off }
              }),
              ({ mod, off }) =>
                Effect.sync(() => {
                  off()
                  mod?.removeListeners?.(1)
                })
            ),
          { bufferSize: 32, strategy: "dropping" }
        )
      }
    })
  )
}
