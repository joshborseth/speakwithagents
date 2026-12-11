import { AudioChunk, SpeechError } from "@swa/protocol"
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  HashMap,
  Layer,
  Option,
  Queue,
  Ref,
  Schedule,
  Schema,
  type Scope,
  ScopedRef,
  Stream
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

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

/** Slices PCM into ~200 ms chunks numbered from `firstSeq`; only the very last one is `final`. */
const slicePcm = (pcm16: Uint8Array, sampleRate: number, firstSeq: number, last: boolean): ReadonlyArray<AudioChunk> => {
  if (pcm16.byteLength === 0) {
    return last ? [new AudioChunk({ seq: firstSeq, pcm16: new Uint8Array(0), sampleRate, final: true })] : []
  }
  const chunks: Array<AudioChunk> = []
  for (let offset = 0, seq = firstSeq; offset < pcm16.byteLength; offset += CHUNK_BYTES, seq++) {
    const end = Math.min(pcm16.byteLength, offset + CHUNK_BYTES)
    chunks.push(
      new AudioChunk({ seq, pcm16: pcm16.slice(offset, end), sampleRate, final: last && end >= pcm16.byteLength })
    )
  }
  return chunks
}

export interface KokoroTtsOptions {
  readonly pythonBin: string
  readonly workerScript: string
  readonly modelDir: string
}

/** One NDJSON line from `scripts/kokoro_worker.py`. */
const WorkerMessage = Schema.Struct({
  ready: Schema.optionalKey(Schema.Boolean),
  voices: Schema.optionalKey(Schema.Number),
  id: Schema.optionalKey(Schema.String),
  sampleRate: Schema.optionalKey(Schema.Int),
  pcmBase64: Schema.optionalKey(Schema.String),
  final: Schema.optionalKey(Schema.Boolean),
  cancelled: Schema.optionalKey(Schema.Boolean),
  error: Schema.optionalKey(Schema.String)
})
const decodeWorkerLine = Schema.decodeUnknownOption(Schema.fromJsonString(WorkerMessage))

const ttsError = (reason: string) => new SpeechError({ stage: "tts", reason })

/** A request's output: decoded sentence PCM, ending at the final message. */
interface Pcm {
  readonly pcm16: Uint8Array
  readonly sampleRate: number
  readonly final: boolean
}

interface WorkerState {
  readonly alive: boolean
  readonly listeners: HashMap.HashMap<string, Queue.Queue<Pcm, SpeechError | Cause.Done>>
}

interface KokoroWorker {
  readonly exited: Deferred.Deferred<void>
  readonly request: (args: {
    readonly voice: string
    readonly lang: string
    readonly text: string
    readonly speed: number
  }) => Stream.Stream<Pcm, SpeechError>
}

const encoder = new TextEncoder()

/**
 * Starts one Kokoro worker process in the current scope (closing the scope kills it) and waits
 * until its model is loaded. Requests are written to stdin as NDJSON; each request's sentence
 * chunks are routed back to it by id. A request whose consumer stops early (barge-in) tells
 * the worker to cancel it, so the next synthesis does not wait behind it.
 */
const startWorker = (options: KokoroTtsOptions): Effect.Effect<
  KokoroWorker,
  SpeechError,
  Scope.Scope | ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner
      .spawn(ChildProcess.make(options.pythonBin, ["-u", options.workerScript, options.modelDir]))
      .pipe(Effect.mapError((e) => ttsError(`Could not start the Kokoro worker: ${e.message}`)))

    const ready = yield* Deferred.make<number, SpeechError>()
    const exited = yield* Deferred.make<void>()
    const state = yield* Ref.make<WorkerState>({ alive: true, listeners: HashMap.empty() })
    const stdin = yield* Queue.unbounded<string>()
    let nextRequestId = 1

    yield* Stream.fromQueue(stdin).pipe(
      Stream.map((line) => encoder.encode(`${line}\n`)),
      Stream.run(handle.stdin),
      Effect.catch((e) => Effect.logWarning(`[tts] Kokoro stdin closed: ${e.message}`)),
      Effect.forkScoped
    )

    const dispatch = (line: string) =>
      Effect.gen(function*() {
        const decoded = decodeWorkerLine(line)
        if (Option.isNone(decoded)) return yield* Effect.logDebug(`[tts] kokoro: ${line.slice(0, 200)}`)
        const msg = decoded.value
        if (msg.ready) return yield* Deferred.succeed(ready, msg.voices ?? 0)
        if (msg.id === undefined) return
        const listener = HashMap.get((yield* Ref.get(state)).listeners, msg.id)
        if (Option.isNone(listener)) return // a cancelled request's late output
        const queue = listener.value
        if (msg.error !== undefined) return yield* Queue.fail(queue, ttsError(msg.error))
        if (msg.pcmBase64 !== undefined) {
          const buf = Buffer.from(msg.pcmBase64, "base64")
          yield* Queue.offer(queue, {
            pcm16: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
            sampleRate: msg.sampleRate ?? 24_000,
            // A worker from before sentence streaming sends one message without `final`.
            final: msg.final ?? true
          })
        }
        if (msg.final ?? true) yield* Queue.end(queue)
      })

    yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach(dispatch),
      Effect.catch((e) => Effect.logWarning(`[tts] Kokoro stdout closed: ${e.message}`)),
      Effect.forkScoped
    )
    yield* handle.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => Effect.logDebug(`[tts] kokoro stderr: ${line}`)),
      Effect.catch((e) => Effect.logDebug(`[tts] Kokoro stderr closed: ${e.message}`)),
      Effect.forkScoped
    )

    // When the process ends, everything waiting on it fails at once and new requests are refused.
    yield* handle.exitCode.pipe(
      Effect.map((code) => `exited with code ${code}`),
      Effect.catch((e) => Effect.succeed(e.message)),
      Effect.flatMap((how) =>
        Effect.gen(function*() {
          const error = ttsError(`Kokoro worker ${how}`)
          const listeners = yield* Ref.modify(state, (s) => [s.listeners, { alive: false, listeners: HashMap.empty() }])
          yield* Deferred.fail(ready, error)
          yield* Effect.forEach(HashMap.values(listeners), (q) => Queue.fail(q, error), { discard: true })
          yield* Deferred.succeed(exited, undefined)
        })
      ),
      Effect.forkScoped
    )

    const voices = yield* Deferred.await(ready).pipe(
      Effect.timeoutOrElse({
        duration: "3 minutes",
        orElse: () => Effect.fail(ttsError("Kokoro worker did not load its model within 3 minutes"))
      })
    )
    yield* Effect.logInfo(`[tts] warm Kokoro worker ready (${voices} voices)`)

    const request: KokoroWorker["request"] = (args) =>
      Stream.unwrap(
        Effect.gen(function*() {
          const id = String(nextRequestId++)
          const queue = yield* Queue.unbounded<Pcm, SpeechError | Cause.Done>()
          const registered = yield* Ref.modify(state, (s) =>
            s.alive
              ? [true, { ...s, listeners: HashMap.set(s.listeners, id, queue) }]
              : [false, s]
          )
          if (!registered) return yield* ttsError("Kokoro worker is restarting")
          yield* Queue.offer(stdin, JSON.stringify({ id, ...args }))
          return Stream.fromQueue(queue).pipe(
            Stream.onExit((exit) =>
              Ref.modify(state, (s) => [HashMap.has(s.listeners, id), { ...s, listeners: HashMap.remove(s.listeners, id) }])
                .pipe(
                  // Stopped before its final chunk (barge-in): stop the worker too.
                  Effect.flatMap((stillListening) =>
                    stillListening && Exit.hasInterrupts(exit)
                      ? Queue.offer(stdin, JSON.stringify({ cancel: id }))
                      : Effect.void
                  ),
                  Effect.asVoid
                )
            )
          )
        })
      )

    return { exited, request }
  })

/**
 * Kokoro-ONNX TTS through a resident Python worker (`scripts/kokoro_worker.py`) that loads
 * kokoro-v1.0.onnx once and streams 24 kHz PCM16 per sentence. The worker is a scoped
 * resource; if it exits it is restarted (with backoff) and requests made meanwhile fail fast.
 */
export const KokoroTtsLive = (
  options: KokoroTtsOptions
): Layer.Layer<Tts, SpeechError, ChildProcessSpawner.ChildProcessSpawner> =>
  Layer.effect(
    Tts,
    Effect.gen(function*() {
      const worker = yield* ScopedRef.fromAcquire(startWorker(options))

      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function*() {
            const current = yield* ScopedRef.get(worker)
            yield* Deferred.await(current.exited)
            yield* Effect.logWarning("[tts] Kokoro worker exited; restarting it")
            yield* ScopedRef.set(worker, startWorker(options)).pipe(
              Effect.tapError((e) => Effect.logWarning(`[tts] Kokoro restart failed: ${e.reason}`)),
              Effect.retry(Schedule.min([Schedule.exponential("1 second", 2), Schedule.spaced("1 minute")]))
            )
          })
        )
      )

      return Tts.of({
        provider: "kokoro-onnx",
        synthesize: ({ lang, speed = 1.0, text, voice }) =>
          Stream.unwrap(
            Effect.map(ScopedRef.get(worker), (current) =>
              current.request({ voice, lang, speed, text }).pipe(
                // Number chunks continuously across sentences.
                Stream.mapAccum(() => 0, (seq, pcm: Pcm) => {
                  const chunks = slicePcm(pcm.pcm16, pcm.sampleRate, seq, pcm.final)
                  return [seq + chunks.length, chunks] as const
                })
              ))
          ).pipe(Stream.withSpan("Tts.kokoro.synthesize", { attributes: { voice, chars: text.length } }))
      })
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
    return Stream.fromIterable(slicePcm(pcm, sampleRate, 0, true))
  }
})
