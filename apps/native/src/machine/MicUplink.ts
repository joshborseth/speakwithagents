import type { AudioChunk, SessionId } from "@swa/protocol"
import { Cause, Clock, Duration, Effect, Exit, Fiber, Queue, Ref, Scope } from "effect"
import { type AttentionByEnvironment, type GatewayClient, joinPcm, type MicResult } from "../services/GatewayClient.ts"

/**
 * Captured audio goes to the gateway in pushes of at least this many bytes
 * (200 ms of 16 kHz PCM16), whatever the microphone's chunk cadence (it
 * depends on the hardware: ~10 to ~50 chunks a second). One RPC per chunk
 * would back up on a slow link.
 */
export const PUSH_BYTES = 6_400

const durationMs = (chunk: AudioChunk) => chunk.pcm16.byteLength / ((chunk.sampleRate / 1000) * 2)

/** How an utterance ended on the gateways, for the voice machine. */
export type MicOutcome = MicResult & { readonly sessionId: SessionId }

// --- Endpointing --------------------------------------------------------------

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
 * While the app speaks, the microphone stays open (the native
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
 * One step of a small energy endpointer for the always-on microphone: it starts an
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
  readonly sessionId: SessionId
  readonly queue: Queue.Queue<AudioChunk, Cause.Done>
  /** Owns the `OpenMic` calls; closing it cancels the utterance on the gateways. */
  readonly scope: Scope.Closeable
  /** The outcome, settle and pump fibers, once `OpenMic` is on its way. */
  readonly fibers: Array<Fiber.Fiber<void>>
}

/**
 * How the endpointer listens: `normal`, or `bargeIn` while the app speaks (stricter
 * thresholds, so the app's own voice past echo cancellation doesn't start an utterance).
 */
export type ListenMode = "normal" | "bargeIn"

export interface MicUplink {
  /**
   * A captured chunk from the microphone, with native's RMS when it sent one.
   * A `final` chunk means the capture ended: the utterance in progress is sent
   * as it is, and `onCaptureEnded` runs.
   */
  readonly offer: (chunk: AudioChunk, rms?: number | null) => Effect.Effect<void>
  /**
   * Turns the endpointer on (with its thresholds) or off. Turning it off sends an
   * utterance in progress as it is; changing thresholds never cuts one.
   */
  readonly setListening: (mode: ListenMode | null) => Effect.Effect<void>
  /** Ignores the start of speech for `duration` (the app's own sounds). An utterance in progress goes on. */
  readonly suppress: (duration: Duration.Input) => Effect.Effect<void>
  /** Drops the utterance in progress without sending the rest of it (muting). */
  readonly cancel: Effect.Effect<void>
}

/**
 * Cuts the always-on microphone into utterances and streams each one to every
 * connected gateway: `OpenMic` when speech starts, batched `PushAudio` in
 * capture order, then `CloseMic` when it ends. Each utterance lives on its own
 * scope, so nothing the voice machine does (a reply starting, another
 * device's words) cuts one short; only `cancel` or the end of the capture does.
 */
export const makeMicUplink = (options: {
  readonly gateway: GatewayClient["Service"]
  readonly scope: Scope.Scope
  readonly newSessionId: Effect.Effect<SessionId>
  /** Each gateway's attention level, read when an utterance starts. */
  readonly attention: Effect.Effect<AttentionByEnvironment>
  /** Speech started and its session is open (`bargeIn`: over the app's own speech). */
  readonly onStart: (sessionId: SessionId, bargeIn: boolean) => Effect.Effect<void>
  /** The utterance ended and the rest of it is on its way to the gateways. */
  readonly onEnd: (sessionId: SessionId) => Effect.Effect<void>
  readonly onOutcome: (outcome: MicOutcome) => Effect.Effect<void>
  /** The microphone sent its `final` chunk. */
  readonly onCaptureEnded: Effect.Effect<void>
  readonly endpointer?: EndpointerConfig | undefined
  readonly bargeInEndpointer?: EndpointerConfig | undefined
}): Effect.Effect<MicUplink> =>
  Effect.gen(function*() {
    const { gateway, onOutcome, scope } = options
    const current = yield* Ref.make<Session | null>(null)
    const listening = yield* Ref.make<ListenMode | null>(null)
    const endpointer = yield* Ref.make<EndpointerState>(initialEndpointer)
    const suppressUntil = yield* Ref.make(0)

    /** Pushes the queue's audio in order until it ends, then closes the utterance. */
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
        while (true) {
          const taken = yield* Effect.result(Queue.takeAll(queue))
          if (taken._tag === "Failure") break
          for (const chunk of taken.success) {
            if (chunk.pcm16.byteLength > 0) {
              parts.push(chunk.pcm16)
              bytes += chunk.pcm16.byteLength
            }
          }
          if (bytes >= PUSH_BYTES) yield* flush
        }
        yield* flush
        yield* gateway.closeMic({ sessionId })
      })

    /**
     * Opens an utterance on the gateways with the audio heard so far. It is current
     * before `OpenMic` goes out, so audio captured meanwhile queues for it. Returns
     * `null` when no gateway can take it, after reporting why.
     */
    const open = (sessionId: SessionId, earlier: ReadonlyArray<AudioChunk>) =>
      Effect.gen(function*() {
        const queue = yield* Queue.unbounded<AudioChunk, Cause.Done>()
        for (const chunk of earlier) yield* Queue.offer(queue, chunk)
        const sessionScope = yield* Scope.fork(scope)
        const session: Session = { sessionId, queue, scope: sessionScope, fibers: [] }
        yield* Ref.set(current, session)
        const attention = yield* options.attention
        const opened = yield* Effect.result(gateway.openMic({ sessionId, attention }).pipe(Scope.provide(sessionScope)))
        if (opened._tag === "Failure") {
          yield* Ref.update(current, (c) => (c === session ? null : c))
          yield* Queue.shutdown(queue)
          yield* Scope.close(sessionScope, Exit.void)
          yield* onOutcome({ _tag: "Failed", sessionId, reason: opened.failure.reason })
          return null
        }
        const mic = opened.success
        const outcomeFiber = yield* mic.outcome.pipe(
          Effect.flatMap((result) => onOutcome({ ...result, sessionId })),
          Effect.forkIn(scope)
        )
        // Every gateway keeps its `OpenMic` until it has answered.
        const settleFiber = yield* mic.settled.pipe(
          Effect.ensuring(Scope.close(sessionScope, Exit.void)),
          Effect.forkIn(scope)
        )
        const pumpFiber = yield* Effect.forkIn(pump(sessionId, queue), scope)
        session.fibers.push(outcomeFiber, settleFiber, pumpFiber)
        return session
      })

    /** Ends the current utterance: the rest goes out and the gateways transcribe it. */
    const finishCurrent = Effect.gen(function*() {
      const session = yield* Ref.getAndSet(current, null)
      if (session === null) return
      yield* Queue.end(session.queue)
      yield* options.onEnd(session.sessionId)
    })

    const cancel = Effect.gen(function*() {
      const session = yield* Ref.getAndSet(current, null)
      yield* Ref.set(endpointer, initialEndpointer)
      if (session === null) return
      yield* Queue.shutdown(session.queue)
      yield* Fiber.interruptAll(session.fibers)
      yield* Scope.close(session.scope, Exit.void)
    })

    const offer = (chunk: AudioChunk, rms: number | null = null): Effect.Effect<void> =>
      Effect.gen(function*() {
        const session = yield* Ref.get(current)
        if (chunk.final) {
          // The capture ended (stopped, or cut by the system): send what was said.
          yield* Ref.set(endpointer, initialEndpointer)
          yield* finishCurrent
          return yield* options.onCaptureEnded
        }
        const mode = yield* Ref.get(listening)
        if (mode === null) {
          if (session !== null) {
            yield* Queue.offer(session.queue, chunk)
            yield* finishCurrent
          }
          return
        }
        const state = yield* Ref.get(endpointer)
        // The app's own sounds can't start an utterance (one already going on keeps going).
        if (!state.speaking && (yield* Clock.currentTimeMillis) < (yield* Ref.get(suppressUntil))) return
        const config = mode === "bargeIn"
          ? (options.bargeInEndpointer ?? BARGE_IN_ENDPOINTER)
          : (options.endpointer ?? DEFAULT_ENDPOINTER)
        const [next, step] = stepEndpointer(state, chunk, config, rms)
        yield* Ref.set(endpointer, next)
        switch (step._tag) {
          case "Quiet":
            return
          case "Start": {
            const sessionId = yield* options.newSessionId
            const opened = yield* open(sessionId, step.chunks)
            if (opened !== null) yield* options.onStart(sessionId, mode === "bargeIn")
            return
          }
          case "Audio":
            if (session !== null) yield* Queue.offer(session.queue, step.chunk)
            return
          case "End":
            if (session !== null) {
              yield* Queue.offer(session.queue, step.chunk)
              yield* finishCurrent
            }
            return
        }
      })

    return {
      offer,
      setListening: (mode) =>
        Effect.gen(function*() {
          const previous = yield* Ref.getAndSet(listening, mode)
          if (mode === null && previous !== null) {
            yield* Ref.set(endpointer, initialEndpointer)
            yield* finishCurrent
          }
        }),
      suppress: (duration) =>
        Effect.gen(function*() {
          const until = (yield* Clock.currentTimeMillis) + Duration.toMillis(Duration.fromInputUnsafe(duration))
          yield* Ref.update(suppressUntil, (u) => Math.max(u, until))
        }),
      cancel
    } satisfies MicUplink
  })
