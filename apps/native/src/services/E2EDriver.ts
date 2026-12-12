import * as Native from "@effect/ui-native/Native"
import { Cause, Context, Duration, Effect, Layer, Ref, Stream } from "effect"
import { VoiceEvent, type VoiceSnapshot, VoiceSession } from "../machine/VoiceMachine.ts"
import { redactTokens } from "../settings/gatewayUrl.ts"
import { AudioBridge } from "./AudioBridge.ts"
import { GatewayClient, type GatewayStatus } from "./GatewayClient.ts"
import { GatewaySettings } from "./GatewaySettings.ts"
import { type E2ELaunch, GatewaySettingsStore } from "./GatewaySettingsStore.ts"
import { callVoid } from "./NativeModule.ts"

/**
 * Lines for the end-to-end test's log (os_log category `E2E` through
 * `SWAGatewaySettings.e2eLog`; native drops them unless the app was launched
 * for the test).
 */
export class E2EReporter extends Context.Service<E2EReporter, {
  readonly log: (line: string) => Effect.Effect<void>
}>()("swa/E2EReporter") {
  static readonly layerNative: Layer.Layer<E2EReporter> = Layer.effect(
    E2EReporter,
    Effect.gen(function*() {
      const device = yield* Native.Device
      return { log: (line) => callVoid(device, "SWAGatewaySettings", "e2eLog", [redactTokens(line)]) }
    })
  )

  /** Records the lines, for tests. */
  static readonly makeFake = Effect.gen(function*() {
    const lines = yield* Ref.make<ReadonlyArray<string>>([])
    return {
      layer: Layer.succeed(E2EReporter, { log: (line) => Ref.update(lines, (all) => [...all, redactTokens(line)]) }),
      lines: Ref.get(lines)
    }
  })
}

export interface PlayedAudio {
  readonly chunks: number
  readonly bytes: number
}

/** Counts the TTS audio the voice machine hands to native playback. */
export class PlaybackProbe extends Context.Service<PlaybackProbe, {
  readonly played: Effect.Effect<PlayedAudio>
}>()("swa/PlaybackProbe") {
  /** `base` with every `playPcmChunk` counted. */
  static readonly wrap = <E, R>(base: Layer.Layer<AudioBridge, E, R>): Layer.Layer<AudioBridge | PlaybackProbe, E, R> =>
    Layer.effectContext(
      Effect.gen(function*() {
        const audio = yield* AudioBridge
        const played = yield* Ref.make<PlayedAudio>({ chunks: 0, bytes: 0 })
        return Context.make(AudioBridge, {
          ...audio,
          playPcmChunk: (chunk) =>
            Ref.update(played, (p) => ({ chunks: p.chunks + 1, bytes: p.bytes + chunk.pcm16.byteLength })).pipe(
              Effect.andThen(audio.playPcmChunk(chunk))
            )
        }).pipe(Context.add(PlaybackProbe, { played: Ref.get(played) }))
      })
    ).pipe(Layer.provide(base))
}

export interface E2ETiming {
  /** Pause after the agents show, so the test can take its screenshot. */
  readonly screenshotPause: Duration.Input
  readonly connectTimeout: Duration.Input
  readonly stepTimeout: Duration.Input
}

export const DEFAULT_E2E_TIMING: E2ETiming = {
  screenshotPause: "4 seconds",
  connectTimeout: "60 seconds",
  stepTimeout: "30 seconds"
}

const describeStatus = (status: GatewayStatus): string => {
  const p = status.personal
  return p._tag === "Failed" ? `Failed (attempt ${p.attempt}): ${p.reason}` : p._tag
}

const isSpeaking = (s: VoiceSnapshot) => s.phase === "HostSpeaking" || s.phase === "AgentSpeaking"

/**
 * The script of the end-to-end test, run inside the real app: it reports
 * whether the app connected to the test gateway and shows its agents, then
 * (with `talk`) follows one voice turn with no button: the always-on
 * microphone hears the test clip (native plays it when capture starts, then
 * silence, so the endpointer ends the utterance by itself), the gateway
 * handles it, and the reply plays. Native starts the clip whenever capture
 * starts, so the driver keeps the app muted until its agents show and then
 * unmutes: the clip plays once, from its start, to a connected app. (Native
 * leads the clip with a second of silence, longer than the pause in listening
 * that follows the unmute cue.) Each step logs one `PASS <step>: <detail>`
 * or `FAIL <step>: <detail>` line; the last line is `DONE`. The test
 * (apps/native/scripts/lib/gateway-e2e.sh) checks the same things from the
 * gateway's side and on screenshots.
 */
export const runE2E = (launch: E2ELaunch, timing: E2ETiming = DEFAULT_E2E_TIMING) =>
  Effect.gen(function*() {
    const reporter = yield* E2EReporter
    yield* script(reporter, launch, timing).pipe(
      Effect.catchCause((cause) =>
        reporter.log(`FAIL driver: ${Cause.pretty(cause).split("\n")[0]}`).pipe(Effect.andThen(reporter.log("DONE")))
      )
    )
  })

const script = (reporter: E2EReporter["Service"], launch: E2ELaunch, timing: E2ETiming) =>
  Effect.gen(function*() {
    const settings = yield* GatewaySettings
    const gateway = yield* GatewayClient
    const session = yield* VoiceSession
    const probe = yield* PlaybackProbe
    const report = (ok: boolean, step: string, detail: string) =>
      reporter.log(`${ok ? "PASS" : "FAIL"} ${step}: ${detail}`)

    // Every snapshot from here on, so a short phase (a brief reply) is never missed.
    const seen: Array<VoiceSnapshot> = []
    yield* session.snapshots.pipe(Stream.runForEach((s) => Effect.sync(() => void seen.push(s))), Effect.forkScoped)
    const latest = Effect.map(session.snapshot, (s) => seen[seen.length - 1] ?? s)
    /** Waits for a snapshot from index `from` on that matches; null on timeout. */
    const waitFor = (from: number, match: (s: VoiceSnapshot) => boolean, timeout: Duration.Input) =>
      Effect.gen(function*() {
        const found = () => seen.slice(from).find(match) ?? null
        const current = yield* session.snapshot
        if (from === 0 && match(current)) return current
        return yield* Effect.gen(function*() {
          while (found() === null) yield* Effect.sleep("50 millis")
          return found()!
        }).pipe(Effect.timeoutOption(timeout), Effect.map((o) => (o._tag === "Some" ? o.value : null)))
      })
    const done = reporter.log("DONE")
    /**
     * Mutes and waits until the app says it is muted. A session reset (the first pairing
     * starts live) can undo a mute, so this is checked again before the clip is wanted.
     */
    const ensureMuted = Effect.gen(function*() {
      for (let attempt = 0; attempt < 5; attempt++) {
        if ((yield* session.snapshot).muted) return
        const from = seen.length
        yield* session.send(VoiceEvent.ToggledMute)
        yield* waitFor(from, (s) => s.muted, "500 millis")
      }
    })

    yield* reporter.log(`START talk=${launch.talk} gateway=${redactTokens(launch.gatewayUrl)}`)

    const live = yield* settings.state.pipe(
      Stream.filter((s) => s.mode === "live"),
      Stream.runHead,
      Effect.timeoutOption("10 seconds")
    )
    yield* report(live._tag === "Some", "live mode", live._tag === "Some" ? "using the test gateway" : "settings never switched to live")
    // Muted until connected, so the clip is not spent on an app that cannot send it yet.
    if (launch.talk) yield* ensureMuted

    const connected = yield* gateway.status.pipe(
      Stream.filter((s) => s.personal._tag === "Connected"),
      Stream.runHead,
      Effect.timeoutOption(timing.connectTimeout)
    )
    if (connected._tag === "None") {
      yield* report(false, "connected", describeStatus(yield* gateway.currentStatus))
      return yield* done
    }
    yield* report(true, "connected", "Personal gateway connected over /rpc")

    const withAgents = yield* waitFor(0, (s) => s.agents.length > 0, timing.stepTimeout)
    if (withAgents === null) {
      yield* report(false, "agents", "the gateway's agents never showed")
      return yield* done
    }
    yield* report(
      true,
      "agents",
      `${withAgents.agents.length}: ${withAgents.agents.map((a) => `${a.persona.name} (${a.title}, ${a.status})`).join("; ")}`
    )
    if (!launch.talk) return yield* done

    // Unmuting opens the microphone, which starts the clip. Its first chunk can turn
    // Listening into Hearing at once, so either counts as the microphone being open.
    yield* ensureMuted
    const unmutedAt = seen.length
    yield* session.send(VoiceEvent.ToggledMute)
    const listening = yield* waitFor(
      unmutedAt,
      (s) => !s.muted && (s.phase === "Listening" || s.phase === "Hearing"),
      timing.stepTimeout
    )
    yield* report(
      listening !== null,
      "listening",
      listening !== null ? "microphone open (test clip)" : `phase ${(yield* latest).phase}: ${(yield* latest).caption}`
    )
    if (listening === null) return yield* done

    // The clip is heard (Hearing), then handled: Thinking, or straight to the reply.
    const listeningAt = seen.indexOf(listening)
    const hearing = yield* waitFor(Math.max(0, listeningAt), (s) => s.phase === "Hearing", timing.stepTimeout)
    const heard = hearing === null
      ? null
      : yield* waitFor(seen.indexOf(hearing), (s) => s.phase === "Thinking" || isSpeaking(s), timing.stepTimeout)
    if (heard === null) {
      const now = yield* latest
      yield* report(
        false,
        "heard",
        hearing === null ? `no speech heard; phase ${now.phase}` : `not handled; phase ${now.phase}, caption "${now.caption}"`
      )
      return yield* done
    }
    yield* report(true, "heard", `${heard.phase}: "${heard.caption}"`)

    const speaking = yield* waitFor(seen.indexOf(heard), isSpeaking, timing.stepTimeout)
    if (speaking === null) {
      const now = yield* latest
      yield* report(false, "reply", `no reply; phase ${now.phase}, caption "${now.caption}"`)
      return yield* done
    }
    yield* report(true, "reply", `${speaking.activeSpeaker.name} (${speaking.phase}): "${speaking.caption}"`)

    const played = yield* Effect.gen(function*() {
      while ((yield* probe.played).bytes === 0) yield* Effect.sleep("50 millis")
      return yield* probe.played
    }).pipe(Effect.timeoutOption(timing.stepTimeout))
    yield* report(
      played._tag === "Some",
      "reply audio",
      played._tag === "Some"
        ? `${played.value.bytes} bytes in ${played.value.chunks} chunk(s) handed to native playback`
        : "no audio reached playback"
    )

    const settled = yield* waitFor(seen.indexOf(speaking) + 1, (s) => s.phase === "Listening", timing.stepTimeout)
    const total = yield* probe.played
    yield* report(
      settled !== null,
      "settled",
      settled !== null
        ? `back to Listening after the reply (${total.bytes} bytes played in all)`
        : `still ${(yield* latest).phase}`
    )
    yield* done
  })

/**
 * Starts `runE2E` when the app was launched for the end-to-end test; does
 * nothing otherwise.
 */
export const E2EDriverLive: Layer.Layer<
  never,
  never,
  E2EReporter | GatewaySettingsStore | GatewaySettings | GatewayClient | VoiceSession | PlaybackProbe
> = Layer.effectDiscard(
  Effect.gen(function*() {
    const store = yield* GatewaySettingsStore
    const saved = yield* Effect.result(store.load)
    if (saved._tag === "Failure" || saved.success.e2e === null) return
    yield* Effect.forkScoped(runE2E(saved.success.e2e))
  })
)
