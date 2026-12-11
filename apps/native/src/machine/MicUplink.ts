import type { AgentId, AudioChunk, SessionId } from "@swa/protocol"
import { Cause, Duration, Effect, Fiber, Queue, Ref, type Scope, Stream } from "effect"
import { type GatewayClient, joinPcm } from "../services/GatewayClient.ts"

/**
 * Captured audio goes to the gateway in pushes of at least this many bytes
 * (200 ms of 16 kHz PCM16): the microphone delivers about 47 small chunks a
 * second, one RPC each would back up on a slow link.
 */
export const PUSH_BYTES = 6_400

const durationMs = (chunk: AudioChunk) => chunk.pcm16.byteLength / ((chunk.sampleRate / 1000) * 2)

/** How a mic session ended, for the voice machine. */
export type MicOutcome =
  | { readonly _tag: "Heard"; readonly sessionId: SessionId; readonly text: string }
  | { readonly _tag: "NothingHeard"; readonly sessionId: SessionId; readonly reason: string | null }

export interface MicParams {
  readonly sessionId: SessionId
  readonly focusAgentId: AgentId | null
  readonly handsFree: boolean
}

// --- Hands-free endpointing ---------------------------------------------------

/** RMS level of 16-bit little-endian PCM, 0...1. */
export const pcmLevel = (pcm16: Uint8Array): number => {
  const samples = Math.floor(pcm16.byteLength / 2)
  if (samples === 0) return 0
  let sum = 0
  for (let i = 0; i < samples; i++) {
    const lo = pcm16[2 * i]!
    const hi = pcm16[2 * i + 1]!
    const value = ((hi << 24) >> 16) | lo
    sum += value * value
  }
  return Math.sqrt(sum / samples) / 32_768
}

export interface EndpointerConfig {
  /** Voiced audio needed before an utterance starts. */
  readonly startMs: number
  /** Silence that ends an utterance. */
  readonly endSilenceMs: number
  /** Audio kept from before the start, so the first syllable isn't cut. */
  readonly prerollMs: number
  /** An utterance is cut off after this long. */
  readonly maxUtteranceMs: number
  /** Below this level is always silence. */
  readonly minLevel: number
  /** Speech is this many times the noise floor. */
  readonly floorRatio: number
}

export const DEFAULT_ENDPOINTER: EndpointerConfig = {
  startMs: 120,
  endSilenceMs: 900,
  prerollMs: 400,
  maxUtteranceMs: 30_000,
  minLevel: 0.012,
  floorRatio: 2.5
}

export interface EndpointerState {
  readonly speaking: boolean
  readonly voicedMs: number
  readonly silenceMs: number
  readonly utteranceMs: number
  readonly noiseFloor: number
  /** Recent audio while not speaking (the preroll), oldest first. */
  readonly preroll: ReadonlyArray<AudioChunk>
}

export const initialEndpointer: EndpointerState = {
  speaking: false,
  voicedMs: 0,
  silenceMs: 0,
  utteranceMs: 0,
  noiseFloor: 0.004,
  preroll: []
}

export type EndpointerStep =
  /** Nothing to send. */
  | { readonly _tag: "Quiet" }
  /** An utterance started: open a session and send `chunks` (the preroll and this chunk). */
  | { readonly _tag: "Start"; readonly chunks: ReadonlyArray<AudioChunk> }
  /** Part of the utterance. */
  | { readonly _tag: "Audio"; readonly chunk: AudioChunk }
  /** The utterance ended after `chunk`. */
  | { readonly _tag: "End"; readonly chunk: AudioChunk }

/**
 * One step of a small energy endpointer for hands-free mode: it starts an
 * utterance after `startMs` of audio well above the noise floor and ends it
 * after `endSilenceMs` of quiet. A pure function, so tests drive it directly.
 */
export const stepEndpointer = (
  state: EndpointerState,
  chunk: AudioChunk,
  config: EndpointerConfig = DEFAULT_ENDPOINTER
): readonly [EndpointerState, EndpointerStep] => {
  const ms = durationMs(chunk)
  if (ms === 0) return [state, { _tag: "Quiet" }]
  const level = pcmLevel(chunk.pcm16)
  const voiced = level >= Math.max(config.minLevel, state.noiseFloor * config.floorRatio)

  if (state.speaking) {
    const silenceMs = voiced ? 0 : state.silenceMs + ms
    const utteranceMs = state.utteranceMs + ms
    if (silenceMs >= config.endSilenceMs || utteranceMs >= config.maxUtteranceMs) {
      return [{ ...initialEndpointer, noiseFloor: state.noiseFloor }, { _tag: "End", chunk }]
    }
    return [{ ...state, silenceMs, utteranceMs }, { _tag: "Audio", chunk }]
  }

  const noiseFloor = voiced ? state.noiseFloor : state.noiseFloor * 0.95 + level * 0.05
  const voicedMs = voiced ? state.voicedMs + ms : 0
  const preroll = [...state.preroll, chunk]
  let prerollMs = preroll.reduce((n, c) => n + durationMs(c), 0)
  while (preroll.length > 1 && prerollMs - durationMs(preroll[0]!) >= config.prerollMs) {
    prerollMs -= durationMs(preroll.shift()!)
  }
  if (voicedMs >= config.startMs) {
    return [
      { speaking: true, voicedMs: 0, silenceMs: 0, utteranceMs: prerollMs, noiseFloor, preroll: [] },
      { _tag: "Start", chunks: preroll }
    ]
  }
  return [{ ...state, noiseFloor, voicedMs, preroll }, { _tag: "Quiet" }]
}

// --- Uplink -------------------------------------------------------------------

interface Session {
  readonly params: MicParams
  readonly queue: Queue.Queue<AudioChunk, Cause.Done>
  readonly fibers: ReadonlyArray<Fiber.Fiber<void>>
  /** Opened by the hands-free endpointer rather than push-to-talk. */
  readonly voiceActivated: boolean
}

export interface MicUplink {
  /** Opens a push-to-talk session; captured audio streams to it until `finish`. */
  readonly start: (params: MicParams) => Effect.Effect<void>
  /**
   * Sends the rest of the audio, up to the microphone's final chunk (or
   * `finalGrace` after this call), then closes the session so the gateway
   * transcribes it.
   */
  readonly finish: Effect.Effect<void>
  /** Drops the current session without transcribing it. */
  readonly cancel: Effect.Effect<void>
  /** A captured chunk from the microphone. */
  readonly offer: (chunk: AudioChunk) => Effect.Effect<void>
  /**
   * Turns the hands-free endpointer on (with the session parameters to use)
   * or off. While on and no push-to-talk session is open, speech opens and
   * closes sessions by itself.
   */
  readonly setVoiceActivation: (params: Omit<MicParams, "sessionId"> | null) => Effect.Effect<void>
}

/**
 * Streams microphone audio to the gateway: `OpenMic`, batched `PushAudio`
 * in capture order, then `CloseMic` once the microphone's last chunk is in.
 * Every session is pinned to the gateway that opened it.
 */
export const makeMicUplink = (options: {
  readonly gateway: GatewayClient["Service"]
  readonly scope: Scope.Scope
  readonly onOutcome: (outcome: MicOutcome) => Effect.Effect<void>
  readonly newSessionId: Effect.Effect<SessionId>
  readonly finalGrace?: Duration.Input | undefined
  readonly endpointer?: EndpointerConfig | undefined
}): Effect.Effect<MicUplink> =>
  Effect.gen(function*() {
    const { gateway, onOutcome, scope } = options
    const finalGrace = Duration.fromInputUnsafe(options.finalGrace ?? "600 millis")
    const current = yield* Ref.make<Session | null>(null)
    /** A finished push-to-talk session still taking the microphone's trailing audio. */
    const draining = yield* Ref.make<Session | null>(null)
    const activation = yield* Ref.make<Omit<MicParams, "sessionId"> | null>(null)
    const endpointer = yield* Ref.make<EndpointerState>(initialEndpointer)

    /** Pushes the queue's audio in order until the final chunk or the end, then closes the session. */
    const pump = (sessionId: SessionId, queue: Queue.Queue<AudioChunk, Cause.Done>) =>
      Effect.gen(function*() {
        let seq = 0
        let parts: Array<Uint8Array> = []
        let bytes = 0
        const flush = Effect.suspend(() => {
          if (bytes === 0) return Effect.void
          const chunk = joinPcm(seq++, parts)
          parts = []
          bytes = 0
          return gateway.pushAudio({ sessionId, chunk })
        })
        let done = false
        while (!done) {
          const taken = yield* Effect.result(Queue.takeAll(queue))
          if (taken._tag === "Failure") break
          for (const chunk of taken.success) {
            if (chunk.pcm16.byteLength > 0) {
              parts.push(chunk.pcm16)
              bytes += chunk.pcm16.byteLength
            }
            if (chunk.final) done = true
          }
          if (bytes >= PUSH_BYTES) yield* flush
        }
        yield* flush
        yield* gateway.closeMic({ sessionId })
      })

    /** Waits for the transcription, so an empty one can end Thinking. */
    const awaitResult = (sessionId: SessionId, results: Stream.Stream<{ readonly text: string }, { readonly reason: string }>) =>
      results.pipe(
        Stream.runFold(() => "", (text, result) => result.text.length > 0 ? result.text : text),
        Effect.matchEffect({
          onSuccess: (text) =>
            onOutcome(
              text.trim().length > 0
                ? { _tag: "Heard", sessionId, text }
                : { _tag: "NothingHeard", sessionId, reason: null }
            ),
          onFailure: (error) => onOutcome({ _tag: "NothingHeard", sessionId, reason: error.reason })
        })
      )

    const open = (params: MicParams, voiceActivated: boolean) =>
      Effect.gen(function*() {
        const queue = yield* Queue.unbounded<AudioChunk, Cause.Done>()
        const results = yield* gateway.openMic(params)
        const resultFiber = yield* Effect.forkIn(awaitResult(params.sessionId, results), scope)
        const pumpFiber = yield* Effect.forkIn(pump(params.sessionId, queue), scope)
        const session: Session = { params, queue, fibers: [resultFiber, pumpFiber], voiceActivated }
        yield* Ref.set(current, session)
        return session
      })

    const endDraining = (session: Session) =>
      Ref.update(draining, (d) => (d === session ? null : d)).pipe(Effect.andThen(Queue.end(session.queue)), Effect.asVoid)

    /**
     * Ends a session. With `grace`, the microphone's trailing audio still goes
     * to it until its final chunk, or `finalGrace` from now.
     */
    const release = (session: Session, grace: boolean) =>
      grace
        ? Ref.set(draining, session).pipe(
          Effect.andThen(Effect.sleep(finalGrace).pipe(Effect.andThen(endDraining(session)), Effect.forkIn(scope))),
          Effect.asVoid
        )
        : Queue.end(session.queue).pipe(Effect.asVoid)

    const takeCurrent = Ref.getAndSet(current, null)

    const finishCurrent = (grace: boolean) =>
      takeCurrent.pipe(Effect.flatMap((session) => session === null ? Effect.void : release(session, grace)))

    const cancel = Effect.gen(function*() {
      const session = yield* takeCurrent
      const drainingSession = yield* Ref.getAndSet(draining, null)
      yield* Ref.set(endpointer, initialEndpointer)
      for (const s of [session, drainingSession]) {
        if (s === null) continue
        yield* Queue.shutdown(s.queue)
        yield* Fiber.interruptAll(s.fibers)
      }
    })

    const offerTo = (session: Session, chunks: ReadonlyArray<AudioChunk>) =>
      Effect.forEach(chunks, (chunk) => Queue.offer(session.queue, chunk), { discard: true })

    const offer = (chunk: AudioChunk): Effect.Effect<void> =>
      Effect.gen(function*() {
        const drainingSession = yield* Ref.get(draining)
        if (drainingSession !== null) {
          yield* Queue.offer(drainingSession.queue, chunk)
          if (chunk.final) yield* endDraining(drainingSession)
          return
        }
        if (chunk.final) return
        const session = yield* Ref.get(current)
        if (session !== null && !session.voiceActivated) {
          yield* Queue.offer(session.queue, chunk)
          return
        }
        const params = yield* Ref.get(activation)
        if (params === null) {
          // A voice-activated session whose activation was turned off: end it with this chunk.
          if (session !== null) {
            yield* Queue.offer(session.queue, chunk)
            yield* finishCurrent(false)
          }
          return
        }
        const [next, step] = stepEndpointer(yield* Ref.get(endpointer), chunk, options.endpointer)
        yield* Ref.set(endpointer, next)
        switch (step._tag) {
          case "Quiet":
            return
          case "Start": {
            const opened = yield* open({ ...params, sessionId: yield* options.newSessionId }, true)
            yield* offerTo(opened, step.chunks)
            return
          }
          case "Audio":
            if (session !== null) yield* Queue.offer(session.queue, step.chunk)
            return
          case "End":
            if (session !== null) {
              yield* Queue.offer(session.queue, step.chunk)
              yield* finishCurrent(false)
            }
            return
        }
      })

    return {
      start: (params) =>
        Effect.gen(function*() {
          yield* finishCurrent(false)
          yield* Ref.set(endpointer, initialEndpointer)
          yield* open(params, false)
        }),
      finish: finishCurrent(true),
      cancel,
      offer,
      setVoiceActivation: (params) =>
        Effect.gen(function*() {
          yield* Ref.set(activation, params)
          if (params === null) {
            yield* Ref.set(endpointer, initialEndpointer)
            const session = yield* Ref.get(current)
            // An utterance in progress is sent as it is.
            if (session?.voiceActivated) yield* finishCurrent(false)
          }
        })
    } satisfies MicUplink
  })
