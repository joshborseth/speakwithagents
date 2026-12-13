import * as Native from "@effect/ui-native/Native"
import { AudioChunk } from "@swa/protocol"
import { Context, type Duration, Effect, Layer, PubSub, Ref, Result, Schema, Stream } from "effect"
import * as Base64 from "effect/encoding/Base64"
import { callPromise, callVoid, events, NativeCallError } from "./NativeModule.ts"

export interface AudioBridgeState {
  /** Every `startCapture` call, failed ones included. */
  /** Whether the (fake) microphone is open right now: started and not stopped since. */
  readonly capturing: boolean
  readonly captureAttempts: number
  /** `startCapture` calls that succeeded. */
  readonly captureStarted: number
  readonly captureStopped: number
  readonly playbackStopped: number
  readonly playedChunks: ReadonlyArray<{
    readonly seq: number
    readonly sampleRate: number
    readonly byteLength: number
  }>
}

/** A microphone chunk and its RMS level (0...1 of full scale) when native measured it. */
export interface CapturedAudio {
  readonly chunk: AudioChunk
  readonly rms: number | null
}

/** Why native playback ended by itself. `stopped` (our own `stopPlayback`) is not reported. */
export type PlaybackEndReason = "drained" | "interrupted" | "deviceChanged"

export interface AudioBridgeFakeHandle {
  readonly layer: Layer.Layer<AudioBridge>
  readonly state: Effect.Effect<AudioBridgeState>
  readonly emitLevel: (level: number) => Effect.Effect<void>
  readonly emitChunk: (chunk: AudioChunk, rms?: number) => Effect.Effect<void>
  /** Native reports that playback ended (by default: the queued audio has played out). */
  readonly emitPlaybackEnded: (reason?: PlaybackEndReason) => Effect.Effect<void>
  /** Makes the next `startCapture` calls fail, like a denied microphone permission. */
  readonly failCapture: (error: NativeCallError | null) => Effect.Effect<void>
  /** Makes `startCapture` take this long to open the microphone, as native can (null: at once). */
  readonly slowCapture: (delay: Duration.Input | null) => Effect.Effect<void>
  readonly reset: Effect.Effect<void>
}

const MODULE = "SWAAudioBridge"

/**
 * `SWAAudioChunk`: 16 kHz PCM16 from the microphone, at a cadence that
 * depends on the hardware (often ~10 chunks a second). Every capture ends
 * with exactly one `final: true` chunk with no audio, also when the system
 * ends it (a call, Siri). `seq` starts at 1 for each capture.
 */
const NativeChunkEvent = Schema.Struct({
  seq: Schema.Number,
  pcm16Base64: Schema.String,
  sampleRate: Schema.optionalKey(Schema.Number),
  final: Schema.optionalKey(Schema.Boolean),
  rms: Schema.optionalKey(Schema.Number)
})

/**
 * `SWAPlaybackEnded`: `drained` once the queued audio has really played out
 * (and nothing was queued for 250 ms after), `interrupted` / `deviceChanged`
 * when the system cut it, `stopped` after every `stopPlayback` call.
 */
const NativePlaybackEnded = Schema.Struct({
  reason: Schema.Literals(["drained", "stopped", "interrupted", "deviceChanged"])
})

/** `startCapture`'s result; `cancelled` when a later stop or start overtook it before the permission answer. */
const NativeStartResult = Schema.NullishOr(Schema.Struct({ cancelled: Schema.optionalKey(Schema.Boolean) }))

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
  /**
   * Starts the microphone, asking for permission the first time (safe to call
   * while it runs). Fails when it is denied (`MIC_PERMISSION_DENIED`), can't
   * start (`AUDIO_CAPTURE_ERROR`), or was overtaken by a later call (`CANCELLED`).
   */
  readonly startCapture: Effect.Effect<void, NativeCallError>
  /** Stops the microphone; native then sends one last `final` chunk. */
  readonly stopCapture: Effect.Effect<void>
  readonly playPcmChunk: (chunk: AudioChunk) => Effect.Effect<void>
  /** Stops playback at once and drops queued audio (barge-in). */
  readonly stopPlayback: Effect.Effect<void>
  readonly levels: Stream.Stream<number>
  readonly pcmChunks: Stream.Stream<CapturedAudio>
  /** Playback ended by itself: played out, or cut by the system. */
  readonly playbackEnded: Stream.Stream<PlaybackEndReason>
}>()("swa/AudioBridge") {
  static readonly makeFake = (): Effect.Effect<AudioBridgeFakeHandle> =>
    Effect.gen(function*() {
      const initial: AudioBridgeState = {
        capturing: false,
        captureAttempts: 0,
        captureStarted: 0,
        captureStopped: 0,
        playbackStopped: 0,
        playedChunks: []
      }
      const stateRef = yield* Ref.make<AudioBridgeState>(initial)
      const failRef = yield* Ref.make<NativeCallError | null>(null)
      const slowRef = yield* Ref.make<Duration.Input | null>(null)
      const levelPubSub = yield* PubSub.sliding<number>(16)
      const chunkPubSub = yield* PubSub.unbounded<CapturedAudio>()
      const endedPubSub = yield* PubSub.unbounded<PlaybackEndReason>()

      const service: Context.Service.Shape<typeof AudioBridge> = {
        startCapture: Effect.gen(function*() {
          yield* Ref.update(stateRef, (s) => ({ ...s, captureAttempts: s.captureAttempts + 1 }))
          const failure = yield* Ref.get(failRef)
          if (failure !== null) return yield* failure
          const slow = yield* Ref.get(slowRef)
          if (slow !== null) yield* Effect.sleep(slow)
          yield* Ref.update(stateRef, (s) => ({ ...s, capturing: true, captureStarted: s.captureStarted + 1 }))
        }),
        stopCapture: Ref.update(stateRef, (s) => ({
          ...s,
          capturing: false,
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
        pcmChunks: Stream.fromPubSub(chunkPubSub),
        playbackEnded: Stream.fromPubSub(endedPubSub)
      }

      return {
        layer: Layer.succeed(AudioBridge, service),
        state: Ref.get(stateRef),
        emitLevel: (level) => PubSub.publish(levelPubSub, level).pipe(Effect.asVoid),
        emitChunk: (chunk, rms) => PubSub.publish(chunkPubSub, { chunk, rms: rms ?? null }).pipe(Effect.asVoid),
        emitPlaybackEnded: (reason = "drained") => PubSub.publish(endedPubSub, reason).pipe(Effect.asVoid),
        failCapture: (error) => Ref.set(failRef, error),
        slowCapture: (delay) => Ref.set(slowRef, delay),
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
        startCapture: callPromise(device, MODULE, "startCapture", [], NativeStartResult).pipe(
          Effect.flatMap((result) =>
            result?.cancelled === true
              ? Effect.fail(
                new NativeCallError({
                  module: MODULE,
                  method: "startCapture",
                  code: "CANCELLED",
                  cause: new Error("Overtaken by a later microphone request")
                })
              )
              : Effect.void
          )
        ),
        stopCapture: callPromise(device, MODULE, "stopCapture", [], Schema.Unknown).pipe(
          Effect.asVoid,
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
        // A large buffer (tens of seconds at any cadence) so a slow consumer
        // delays audio rather than cutting words out of it.
        pcmChunks: events(device, MODULE, "SWAAudioChunk", NativeChunkEvent, { bufferSize: 512, strategy: "dropping" })
          .pipe(
            Stream.filterMap((event) => {
              const pcm16 = event.pcm16Base64.length === 0 ? Result.succeed(new Uint8Array(0)) : Base64.decode(event.pcm16Base64)
              return Result.isSuccess(pcm16)
                ? Result.succeed({
                  chunk: new AudioChunk({
                    seq: Math.trunc(event.seq),
                    pcm16: pcm16.success,
                    sampleRate: Math.trunc(event.sampleRate ?? 16_000),
                    final: event.final ?? false
                  }),
                  rms: event.rms ?? null
                })
                : Result.failVoid
            })
          ),
        playbackEnded: events(device, MODULE, "SWAPlaybackEnded", NativePlaybackEnded, {
          bufferSize: 8,
          strategy: "sliding"
        }).pipe(Stream.filterMap((event) =>
          // `stopped` is our own `stopPlayback`, also the one before a new utterance: not an end.
          event.reason === "stopped" ? Result.failVoid : Result.succeed(event.reason)
        ))
      }
    })
  )
}
