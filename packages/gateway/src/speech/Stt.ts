import type { ModelId } from "@kitlangton/hex"
import * as Hex from "@kitlangton/hex/effect"
import { SpeechError, SttResult } from "@swa/protocol"
import { Context, Effect, Layer, ScopedRef, Semaphore } from "effect"

/**
 * Wraps raw 16-bit signed little-endian mono PCM bytes in a 44-byte RIFF/WAV header
 * so @kitlangton/hex/effect can transcribe directly without spawning ffmpeg.
 */
export const pcm16ToWav = (pcm16: Uint8Array, sampleRate = 16_000, channels = 1): Uint8Array => {
  const bytesPerSample = 2
  const byteRate = sampleRate * channels * bytesPerSample
  const blockAlign = channels * bytesPerSample
  const header = new ArrayBuffer(44)
  const view = new DataView(header)

  const writeStr = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i))
  }

  writeStr(0, "RIFF")
  view.setUint32(4, 36 + pcm16.byteLength, true)
  writeStr(8, "WAVE")
  writeStr(12, "fmt ")
  view.setUint32(16, 16, true) // PCM fmt chunk size
  view.setUint16(20, 1, true) // AudioFormat = PCM
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, 16, true) // BitsPerSample
  writeStr(36, "data")
  view.setUint32(40, pcm16.byteLength, true)

  const wav = new Uint8Array(44 + pcm16.byteLength)
  wav.set(new Uint8Array(header), 0)
  wav.set(pcm16, 44)
  return wav
}

export class Stt extends Context.Service<Stt, {
  readonly provider: string
  readonly transcribePcm16: (
    pcm16: Uint8Array,
    sampleRate: number
  ) => Effect.Effect<SttResult, SpeechError>
}>()("swa/Stt") {}

export interface HexSttOptions {
  readonly hexBin: string
  readonly model: ModelId
  readonly language: string
}

const sttError = (reason: string) => new SpeechError({ stage: "stt", reason })

/**
 * Embedded Hex STT via @kitlangton/hex/effect (`hex service --embedded`), one request at a time.
 * The Hex helper process is a scoped resource held in a `ScopedRef`: if it exits (it crashed,
 * or an interrupted request closed it), the next request starts a fresh one and retries once.
 * A transcription runs uninterruptibly, because Hex closes the transcriber when an in-flight
 * request is cancelled and restarting reloads the model.
 */
export const HexSttLive = (options: HexSttOptions): Layer.Layer<Stt, SpeechError> =>
  Layer.effect(
    Stt,
    Effect.gen(function*() {
      // Model download/verify/load progress arrives through a plain callback: log it with the
      // layer's services (logger, tracer).
      const runLog = Effect.runForkWith(yield* Effect.context<never>())
      const start = Hex.create({
        command: [options.hexBin, "service", "--embedded"],
        model: options.model,
        language: options.language,
        onProgress: (progress) => void runLog(Effect.logInfo(`[stt] Hex model ${progress.type}`, progress))
      }).pipe(
        Effect.tap((t) =>
          Effect.logInfo(`[stt] embedded Hex ready (model=${options.model}, lang=${options.language}, pid=${t.pid})`)
        ),
        Effect.mapError((e) => sttError(`Failed to start embedded Hex (${options.hexBin}): ${e.message}`)),
        Effect.withSpan("Stt.hex.start")
      )
      const transcriber = yield* ScopedRef.fromAcquire(start)
      const lock = yield* Semaphore.make(1)

      const transcribeOnce = (wav: Uint8Array) =>
        ScopedRef.get(transcriber).pipe(Effect.flatMap((t) => Effect.uninterruptible(t.transcribe(wav))))

      return Stt.of({
        provider: `hex:${options.model}`,
        transcribePcm16: (pcm16, sampleRate) =>
          lock.withPermits(1)(
            Effect.gen(function*() {
              const wav = pcm16ToWav(pcm16, sampleRate, 1)
              const result = yield* transcribeOnce(wav).pipe(
                Effect.catchTag("Hex.StartupError", (e) =>
                  Effect.logWarning(`[stt] Hex helper is gone (${e.code}); restarting it`).pipe(
                    Effect.andThen(ScopedRef.set(transcriber, start)),
                    Effect.andThen(transcribeOnce(wav))
                  )
                ),
                Effect.mapError((e) => (e._tag === "SpeechError" ? e : sttError(`Hex transcribe failed: ${e.message}`)))
              )
              yield* Effect.annotateCurrentSpan({ "stt.durationMs": result.durationMs })
              return new SttResult({ text: result.transcript.trim(), partial: false, durationMs: result.durationMs })
            })
          ).pipe(Effect.withSpan("Stt.hex.transcribe", { attributes: { pcmBytes: pcm16.byteLength, sampleRate } }))
      })
    })
  )

/** Deterministic fake STT for tests & --demo mode (never needs the Hex binary). */
export const FakeSttLive = (
  resolver: (pcm16: Uint8Array, sampleRate: number) => string = () =>
    "Ask George whether the migration ran on staging"
): Layer.Layer<Stt> =>
  Layer.succeed(Stt, {
    provider: "fake-hex",
    transcribePcm16: (pcm16, sampleRate) =>
      Effect.succeed(new SttResult({ text: resolver(pcm16, sampleRate), partial: false, durationMs: 42 })).pipe(
        Effect.withSpan("Stt.fake.transcribe")
      )
  })
