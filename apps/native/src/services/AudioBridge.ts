import * as Native from "@effect/ui-native/Native"
import { AudioChunk } from "@swa/protocol"
import { Context, Effect, Layer, PubSub, Ref, Result, Schema, Stream } from "effect"
import * as Base64 from "effect/encoding/Base64"
import { callPromise, callVoid, events, type NativeCallError } from "./NativeModule.ts"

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
  /** Makes the next `startCapture` calls fail, like a denied microphone permission. */
  readonly failCapture: (error: NativeCallError | null) => Effect.Effect<void>
  readonly reset: Effect.Effect<void>
}

const MODULE = "SWAAudioBridge"

/** `SWAAudioChunk`: 16 kHz PCM16 from the microphone. The last one of a capture has `final: true` and no audio. */
const NativeChunkEvent = Schema.Struct({
  seq: Schema.Number,
  pcm16Base64: Schema.String,
  sampleRate: Schema.optionalKey(Schema.Number),
  final: Schema.optionalKey(Schema.Boolean)
})

/** `SWAAudioLevel`: 0...1 RMS level of the microphone (`source: "input"`) or playback (`"output"`). */
const NativeLevelEvent = Schema.Struct({
  level: Schema.Number,
  source: Schema.optionalKey(Schema.String)
})

/**
 * Native microphone capture, level metering, and streaming PCM audio playback.
 * Wraps the Swift `SWAAudioBridge` module through `@effect/ui-native`'s `Native.Device`.
 */
export class AudioBridge extends Context.Service<AudioBridge, {
  /** Starts the microphone, asking for permission the first time. Fails when it is denied. */
  readonly startCapture: Effect.Effect<void, NativeCallError>
  /** Stops the microphone; native then sends one last `final` chunk. */
  readonly stopCapture: Effect.Effect<void>
  readonly playPcmChunk: (chunk: AudioChunk) => Effect.Effect<void>
  /** Stops playback at once and drops queued audio (barge-in). */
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
      const failRef = yield* Ref.make<NativeCallError | null>(null)
      const levelPubSub = yield* PubSub.sliding<number>(16)
      const chunkPubSub = yield* PubSub.unbounded<AudioChunk>()

      const service: Context.Service.Shape<typeof AudioBridge> = {
        startCapture: Effect.gen(function*() {
          const failure = yield* Ref.get(failRef)
          if (failure !== null) return yield* failure
          yield* Ref.update(stateRef, (s) => ({ ...s, captureStarted: s.captureStarted + 1 }))
        }),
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
            Stream.mapAccum(
              () => 0,
              (t) => [t + 1, [Math.round(((Math.sin(t / 5) + 1) / 2) * 100) / 100]] as const
            )
          )
        ),
        pcmChunks: Stream.fromPubSub(chunkPubSub)
      }

      return {
        layer: Layer.succeed(AudioBridge, service),
        state: Ref.get(stateRef),
        emitLevel: (level) => PubSub.publish(levelPubSub, level).pipe(Effect.asVoid),
        emitChunk: (chunk) => PubSub.publish(chunkPubSub, chunk).pipe(Effect.asVoid),
        failCapture: (error) => Ref.set(failRef, error),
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

      return {
        startCapture: callPromise(device, MODULE, "startCapture", [], Schema.Unknown).pipe(Effect.asVoid),
        stopCapture: callPromise(device, MODULE, "stopCapture", [], Schema.Unknown).pipe(
          Effect.catch((error) => Effect.logWarning(`[audio] stopCapture failed: ${error.message}`))
        ),
        // `effect/encoding/Base64` rather than `btoa`: no per-byte string
        // building, and no reliance on the engine's globals.
        playPcmChunk: (chunk) =>
          chunk.pcm16.byteLength < 2
            ? Effect.void
            : callVoid(device, MODULE, "playPcmChunk", [Base64.encode(chunk.pcm16), chunk.sampleRate]),
        stopPlayback: callVoid(device, MODULE, "stopPlayback"),
        levels: events(device, MODULE, "SWAAudioLevel", NativeLevelEvent, { bufferSize: 4, strategy: "sliding" })
          .pipe(Stream.map((event) => Math.max(0, Math.min(1, event.level)))),
        // About 47 chunks a second; a large buffer so a slow consumer delays
        // audio rather than cutting words out of it.
        pcmChunks: events(device, MODULE, "SWAAudioChunk", NativeChunkEvent, { bufferSize: 512, strategy: "dropping" })
          .pipe(
            Stream.filterMap((event) => {
              const pcm16 = event.pcm16Base64.length === 0 ? Result.succeed(new Uint8Array(0)) : Base64.decode(event.pcm16Base64)
              return Result.isSuccess(pcm16)
                ? Result.succeed(
                  new AudioChunk({
                    seq: Math.trunc(event.seq),
                    pcm16: pcm16.success,
                    sampleRate: Math.trunc(event.sampleRate ?? 16_000),
                    final: event.final ?? false
                  })
                )
                : Result.failVoid
            })
          )
      }
    })
  )
}
