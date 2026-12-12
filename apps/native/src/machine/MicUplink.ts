import type { AgentId, AudioChunk, SessionId } from "@swa/protocol"
import { Cause, Clock, Duration, Effect, Exit, Fiber, Queue, Ref, Scope, Stream } from "effect"
import { type GatewayClient, joinPcm } from "../services/GatewayClient.ts"

/**
 * Captured audio goes to the gateway in pushes of at least this many bytes
 * (200 ms of 16 kHz PCM16), whatever the microphone's chunk cadence (it
 * depends on the hardware: ~10 to ~50 chunks a second). One RPC per chunk
 * would back up on a slow link.
 */
export const PUSH_BYTES = 6_400

const durationMs = (chunk: AudioChunk) => chunk.pcm16.byteLength / ((chunk.sampleRate / 1000) * 2)

/**
 * How a mic session ended, for the voice machine: transcribed to words, to
 * nothing (or transcription failed), or it failed around that: it couldn't
 * open (no gateway for it), or the gateway couldn't route what it heard.
 */
export type MicOutcome =
  | { readonly _tag: "Heard"; readonly sessionId: SessionId; readonly text: string }
  | { readonly _tag: "NothingHeard"; readonly sessionId: SessionId; readonly reason: string | null }
  | {
    readonly _tag: "Failed"
    readonly sessionId: SessionId
    readonly stage: "open" | "route"
    readonly reason: string
  }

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

/**
 * While an agent speaks in hands-free, the microphone stays open (the native
 * side runs Apple's echo-cancelling voice processing) so the user can cut in.
 * What gets past echo cancellation is the agent's voice 20-30 dB down: an
 * RMS level well under 0.02 for TTS that plays near full scale, while a
 * person speaking to the phone reads about 0.05-0.2. So barge-in needs a
 * level of 0.05 and 4x the floor, held for 300 ms: longer than any feedback
 * tick or snap, and 3 syllables' worth of real speech.
 */
export const BARGE_IN_ENDPOINTER: EndpointerConfig = {
  ...DEFAULT_ENDPOINTER,
  startMs: 300,
  minLevel: 0.05,
  floorRatio: 4
}

/** Mic audio is ignored this long after the app plays a feedback cue (they last up to ~250 ms). */
export const CUE_HANGOVER = Duration.millis(400)

/** And this long after agent speech ends: room echo and the canceller settling. */
export const SPEECH_TAIL_HANGOVER = Duration.millis(300)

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
  config: EndpointerConfig = DEFAULT_ENDPOINTER,
  /** The chunk's RMS when native measured it; computed from the samples otherwise. */
  rms: number | null = null
): readonly [EndpointerState, EndpointerStep] => {
  // All timing is in milliseconds of audio, so the chunk size doesn't matter.
  const ms = durationMs(chunk)
  if (ms === 0) return [state, { _tag: "Quiet" }]
  const level = rms ?? pcmLevel(chunk.pcm16)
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
  /** Owns the `OpenMic` call; closing it cancels the session on the gateway. */
  readonly scope: Scope.Closeable
  /** The result and pump fibers, once `OpenMic` is on its way. */
  readonly fibers: Array<Fiber.Fiber<void>>
  /** Opened by the hands-free endpointer rather than push-to-talk. */
  readonly voiceActivated: boolean
}

/** Hands-free listening: where sessions go, and whether an agent is speaking (barge-in thresholds). */
export interface VoiceActivation {
  readonly focusAgentId: AgentId | null
  readonly handsFree: boolean
  /** An agent is speaking: use `BARGE_IN_ENDPOINTER`, and call `onBargeIn` when speech starts. */
  readonly bargeIn: boolean
}

/** Push-to-talk audio held between `arm` and `start`: at most this much (10 s of 16 kHz PCM16). */
export const ARMED_MAX_BYTES = 320_000

export interface MicUplink {
  /**
   * The microphone is about to start for push-to-talk: keep what it captures
   * from now until `start`, instead of dropping it. Native sends its first
   * chunks as soon as capture starts, before `startCapture` has resolved and
   * `start` has run; without this the first syllable was lost.
   */
  readonly arm: Effect.Effect<void>
  /** The microphone didn't start after all: drop what `arm` kept. */
  readonly disarm: Effect.Effect<void>
  /**
   * Opens a push-to-talk session; what was captured since `arm`, then
   * captured audio, streams to it until `finish`.
   */
  readonly start: (params: MicParams) => Effect.Effect<void>
  /**
   * Sends the rest of the audio, up to the microphone's final chunk (or
   * `finalGrace` after this call), then closes the session so the gateway
   * transcribes it.
   */
  readonly finish: Effect.Effect<void>
  /** Drops the current session without transcribing it. */
  readonly cancel: Effect.Effect<void>
  /**
   * A captured chunk from the microphone, with native's RMS when it sent one.
   * A `final` chunk nobody asked for (the system ended the capture) ends the
   * session in progress, which is then transcribed.
   */
  readonly offer: (chunk: AudioChunk, rms?: number | null) => Effect.Effect<void>
  /**
   * Turns the hands-free endpointer on (with the session parameters to use)
   * or off. While on and no push-to-talk session is open, speech opens and
   * closes sessions by itself.
   */
  readonly setVoiceActivation: (activation: VoiceActivation | null) => Effect.Effect<void>
  /** Ignores the start of speech for `duration` (the app's own sounds). An utterance in progress goes on. */
  readonly suppress: (duration: Duration.Input) => Effect.Effect<void>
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
  /**
   * Speech started while an agent was speaking in hands-free. It runs once
   * the session for that speech is open (its `OpenMic` sent), with its id.
   */
  readonly onBargeIn?: ((sessionId: SessionId) => Effect.Effect<void>) | undefined
  readonly newSessionId: Effect.Effect<SessionId>
  readonly finalGrace?: Duration.Input | undefined
  readonly endpointer?: EndpointerConfig | undefined
  readonly bargeInEndpointer?: EndpointerConfig | undefined
}): Effect.Effect<MicUplink> =>
  Effect.gen(function*() {
    const { gateway, onOutcome, scope } = options
    const finalGrace = Duration.fromInputUnsafe(options.finalGrace ?? "600 millis")
    const current = yield* Ref.make<Session | null>(null)
    /** A finished push-to-talk session still taking the microphone's trailing audio. */
    const draining = yield* Ref.make<Session | null>(null)
    const activation = yield* Ref.make<VoiceActivation | null>(null)
    const endpointer = yield* Ref.make<EndpointerState>(initialEndpointer)
    const suppressUntil = yield* Ref.make(0)
    /** Chunks captured since `arm` (null: not armed), oldest first. */
    const armed = yield* Ref.make<ReadonlyArray<AudioChunk> | null>(null)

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
        // The gateway routes what it heard inside CloseMic: a failure there is the user's to see.
        yield* gateway.closeMic({ sessionId }).pipe(
          Effect.catch((error) => onOutcome({ _tag: "Failed", sessionId, stage: "route", reason: error.reason }))
        )
      })

    /** Waits for the transcription, so an empty one can end Thinking. */
    const awaitResult = (
      sessionId: SessionId,
      results: Stream.Stream<{ readonly text: string }, { readonly reason: string }>
    ) =>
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

    /**
     * Opens a session. It is current before `OpenMic` goes out, so audio
     * captured meanwhile queues for it (the gateway also buffers frames that
     * overtake their `OpenMic`). Returns `null` when no gateway can take it,
     * after reporting why.
     */
    const open = (params: MicParams, voiceActivated: boolean, earlier: ReadonlyArray<AudioChunk> = []) =>
      Effect.gen(function*() {
        const queue = yield* Queue.unbounded<AudioChunk, Cause.Done>()
        // Audio captured before the session existed goes first.
        for (const chunk of earlier) yield* Queue.offer(queue, chunk)
        const sessionScope = yield* Scope.fork(scope)
        const session: Session = { params, queue, scope: sessionScope, fibers: [], voiceActivated }
        yield* Ref.set(current, session)
        // Returns once `OpenMic` is on its way, so the pump's first push follows it.
        const opened = yield* Effect.result(gateway.openMic(params).pipe(Scope.provide(sessionScope)))
        if (opened._tag === "Failure") {
          yield* Ref.update(current, (c) => (c === session ? null : c))
          yield* Queue.shutdown(queue)
          yield* Scope.close(sessionScope, Exit.void)
          yield* onOutcome({ _tag: "Failed", sessionId: params.sessionId, stage: "open", reason: opened.failure.reason })
          return null
        }
        const resultFiber = yield* awaitResult(params.sessionId, opened.success).pipe(
          Effect.ensuring(Scope.close(sessionScope, Exit.void)),
          Effect.forkIn(scope)
        )
        const pumpFiber = yield* Effect.forkIn(pump(params.sessionId, queue), scope)
        session.fibers.push(resultFiber, pumpFiber)
        return session
      })

    const endDraining = (session: Session) =>
      Ref.update(draining, (d) => (d === session ? null : d)).pipe(
        Effect.andThen(Queue.end(session.queue)),
        Effect.asVoid
      )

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
        yield* Scope.close(s.scope, Exit.void)
      }
    })

    const offerTo = (session: Session, chunks: ReadonlyArray<AudioChunk>) =>
      Effect.forEach(chunks, (chunk) => Queue.offer(session.queue, chunk), { discard: true })

    const offer = (chunk: AudioChunk, rms: number | null = null): Effect.Effect<void> =>
      Effect.gen(function*() {
        const drainingSession = yield* Ref.get(draining)
        if (drainingSession !== null) {
          yield* Queue.offer(drainingSession.queue, chunk)
          if (chunk.final) yield* endDraining(drainingSession)
          return
        }
        const session = yield* Ref.get(current)
        const held = yield* Ref.get(armed)
        if (held !== null && session === null) {
          // Push-to-talk is starting: keep the audio for its session. A capture that
          // ended before the session opened leaves nothing worth sending.
          if (chunk.final) return yield* Ref.set(armed, [])
          let kept = [...held, chunk]
          let bytes = kept.reduce((n, c) => n + c.pcm16.byteLength, 0)
          while (bytes > ARMED_MAX_BYTES && kept.length > 1) {
            bytes -= kept[0]!.pcm16.byteLength
            kept = kept.slice(1)
          }
          return yield* Ref.set(armed, kept)
        }
        if (chunk.final) {
          // The capture ended without a release (a call, Siri, a lost device):
          // send what was said. A capture that restarts later opens new sessions.
          yield* Ref.set(endpointer, initialEndpointer)
          if (session !== null) yield* finishCurrent(false)
          return
        }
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
        const state = yield* Ref.get(endpointer)
        // The app's own sounds can't start an utterance (one already going on keeps going).
        if (!state.speaking && (yield* Clock.currentTimeMillis) < (yield* Ref.get(suppressUntil))) return
        const config = params.bargeIn
          ? (options.bargeInEndpointer ?? BARGE_IN_ENDPOINTER)
          : (options.endpointer ?? DEFAULT_ENDPOINTER)
        const [next, step] = stepEndpointer(state, chunk, config, rms)
        yield* Ref.set(endpointer, next)
        switch (step._tag) {
          case "Quiet":
            return
          case "Start": {
            const sessionId = yield* options.newSessionId
            const opened = yield* open({
              focusAgentId: params.focusAgentId,
              handsFree: params.handsFree,
              sessionId
            }, true)
            if (opened === null) return
            yield* offerTo(opened, step.chunks)
            if (params.bargeIn && options.onBargeIn !== undefined) yield* options.onBargeIn(sessionId)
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
      arm: Ref.update(armed, (held) => held ?? []),
      disarm: Ref.set(armed, null),
      start: (params) =>
        Effect.gen(function*() {
          yield* finishCurrent(false)
          yield* Ref.set(endpointer, initialEndpointer)
          const earlier = (yield* Ref.getAndSet(armed, null)) ?? []
          yield* open(params, false, earlier)
        }),
      finish: finishCurrent(true),
      cancel: Ref.set(armed, null).pipe(Effect.andThen(cancel)),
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
        }),
      suppress: (duration) =>
        Effect.gen(function*() {
          const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(Duration.fromInputUnsafe(duration))
          yield* Ref.update(suppressUntil, (u) => Math.max(u, until))
        })
    } satisfies MicUplink
  })
