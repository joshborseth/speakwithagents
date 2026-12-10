import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"
import { AudioChunk, SpeechError } from "@swa/protocol"
import { Context, Deferred, Effect, Layer, Semaphore, Stream } from "effect"

export class Tts extends Context.Service<Tts, {
  readonly provider: string
  readonly synthesize: (args: {
    readonly voice: string
    readonly lang: "en-us" | "en-gb"
    readonly text: string
    readonly speed?: number
  }) => Stream.Stream<AudioChunk, SpeechError>
}>()("swa/Tts") {}

const CHUNK_BYTES = 9_600 // ~200ms of 24kHz 16-bit mono PCM

const slicePcmToChunks = (pcm16: Uint8Array, sampleRate: number): ReadonlyArray<AudioChunk> => {
  if (pcm16.byteLength === 0) {
    return [new AudioChunk({ seq: 0, pcm16: new Uint8Array(0), sampleRate, final: true })]
  }
  const chunks: AudioChunk[] = []
  let seq = 0
  for (let offset = 0; offset < pcm16.byteLength; offset += CHUNK_BYTES) {
    const end = Math.min(pcm16.byteLength, offset + CHUNK_BYTES)
    chunks.push(
      new AudioChunk({
        seq: seq++,
        pcm16: pcm16.slice(offset, end),
        sampleRate,
        final: end >= pcm16.byteLength
      })
    )
  }
  return chunks
}

export interface KokoroTtsOptions {
  readonly pythonBin: string
  readonly workerScript: string
  readonly modelDir: string
}

interface WorkerResponse {
  readonly id?: string
  readonly ready?: boolean
  readonly voices?: number
  readonly sampleRate?: number
  readonly pcmBase64?: string
  readonly error?: string
}

/**
 * Resident Kokoro-ONNX worker process managed by Effect Scope.
 * Loads kokoro-v1.0.onnx + voices-v1.0.bin once; synthesizes 24kHz PCM16 at ~3x realtime on CPU.
 */
export const KokoroTtsLive = (options: KokoroTtsOptions): Layer.Layer<Tts, SpeechError> =>
  Layer.effect(
    Tts,
    Effect.gen(function*() {
      const ready = yield* Deferred.make<number, SpeechError>()
      const pending = new Map<
        string,
        Deferred.Deferred<{ readonly pcm16: Uint8Array; readonly sampleRate: number }, SpeechError>
      >()
      let nextReqId = 1

      const child: ChildProcessWithoutNullStreams = yield* Effect.acquireRelease(
        Effect.sync(() =>
          spawn(options.pythonBin, ["-u", options.workerScript, options.modelDir], {
            stdio: ["pipe", "pipe", "pipe"]
          })
        ),
        (proc) =>
          Effect.sync(() => {
            try {
              proc.stdin.end()
              proc.kill("SIGTERM")
            } catch {
              // ignore already exited
            }
          })
      )

      const rl = createInterface({ input: child.stdout })
      rl.on("line", (line) => {
        try {
          const msg = JSON.parse(line) as WorkerResponse
          if (msg.ready) {
            Deferred.doneUnsafe(ready, Effect.succeed(msg.voices ?? 54))
            return
          }
          if (msg.id) {
            const waiter = pending.get(msg.id)
            if (!waiter) return
            pending.delete(msg.id)
            if (msg.error || !msg.pcmBase64) {
              Deferred.doneUnsafe(
                waiter,
                Effect.fail(new SpeechError({ stage: "tts", reason: msg.error ?? "Empty Kokoro output" }))
              )
            } else {
              const buf = Buffer.from(msg.pcmBase64, "base64")
              Deferred.doneUnsafe(
                waiter,
                Effect.succeed({
                  pcm16: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
                  sampleRate: msg.sampleRate ?? 24_000
                })
              )
            }
          }
        } catch {
          // ignore non-JSON stdout noise from onnxruntime
        }
      })

      child.on("exit", (code) => {
        const err = new SpeechError({ stage: "tts", reason: `Kokoro worker exited with code ${String(code)}` })
        Deferred.doneUnsafe(ready, Effect.fail(err))
        for (const waiter of pending.values()) {
          Deferred.doneUnsafe(waiter, Effect.fail(err))
        }
        pending.clear()
      })

      const voices = yield* Deferred.await(ready)
      const semaphore = yield* Semaphore.make(1)
      yield* Effect.logInfo(`[tts] Warm Kokoro worker ready (${voices} voices)`)

      return {
        provider: "kokoro-onnx",
        synthesize: ({ voice, lang, text, speed = 1.0 }) =>
          Stream.unwrap(
            semaphore.withPermits(1)(
              Effect.gen(function*() {
                const id = String(nextReqId++)
                const deferred = yield* Deferred.make<
                  { readonly pcm16: Uint8Array; readonly sampleRate: number },
                  SpeechError
                >()
                pending.set(id, deferred)
                child.stdin.write(JSON.stringify({ id, voice, lang, speed, text }) + "\n")
                const { pcm16, sampleRate } = yield* Deferred.await(deferred)
                return Stream.fromIterable(slicePcmToChunks(pcm16, sampleRate))
              }).pipe(Effect.withSpan("tts.kokoro.synthesize"))
            )
          )
      }
    })
  )

/** Deterministic fake TTS (synthesizes a short soft sine tone PCM16) for tests & --demo mode. */
export const FakeTtsLive: Layer.Layer<Tts> = Layer.succeed(Tts, {
  provider: "fake-kokoro",
  synthesize: ({ text }) => {
    const sampleRate = 24_000
    const samplesCount = Math.min(sampleRate, Math.max(2400, text.length * 40))
    const pcm = new Uint8Array(samplesCount * 2)
    const view = new DataView(pcm.buffer)
    for (let i = 0; i < samplesCount; i++) {
      const s = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 320) * 1800)
      view.setInt16(i * 2, s, true)
    }
    return Stream.fromIterable(slicePcmToChunks(pcm, sampleRate))
  }
})
