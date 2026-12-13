import {
  type Agent,
  type AgentId,
  type Attention,
  AudioChunk,
  type Environment,
  type Events,
  type GatewayEvent,
  GatewayRpcs,
  PeerAgent,
  type Presence,
  type SessionId,
  type SttResult
} from "@swa/protocol"
import {
  Cause,
  Clock,
  Context,
  Data,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Predicate,
  PubSub,
  Queue,
  Ref,
  Schedule,
  Schema,
  Scope,
  Semaphore,
  Stream,
  SubscriptionRef
} from "effect"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"
import { redactTokens } from "../settings/gatewayUrl.ts"

export interface GatewayConfig {
  readonly personalUrl?: string | null | undefined
  readonly workUrl?: string | null | undefined
}

export interface GatewayConnectionStatus {
  readonly personalConnected: boolean
  readonly workConnected: boolean
}

/** One environment's connection, as the settings screen and offline banner show it. */
export const EnvConnectionState = Schema.Union([
  Schema.TaggedStruct("NotSet", {}),
  Schema.TaggedStruct("Connecting", { attempt: Schema.Number }),
  Schema.TaggedStruct("Connected", {}),
  /** The last attempt failed; the client keeps retrying with backoff. */
  Schema.TaggedStruct("Failed", { reason: Schema.String, attempt: Schema.Number })
])
export type EnvConnectionState = typeof EnvConnectionState.Type

export const GatewayStatus = Schema.Struct({
  personal: EnvConnectionState,
  work: EnvConnectionState
})
export type GatewayStatus = typeof GatewayStatus.Type

export const NOT_SET: EnvConnectionState = { _tag: "NotSet" }
export const UNCONFIGURED_STATUS: GatewayStatus = { personal: NOT_SET, work: NOT_SET }

export const toConnectionStatus = (status: GatewayStatus): GatewayConnectionStatus => ({
  personalConnected: status.personal._tag === "Connected",
  workConnected: status.work._tag === "Connected"
})

/** A gateway call that reached no gateway, or that the gateway refused. */
export class GatewayCallError extends Data.TaggedError("GatewayCallError")<{
  readonly rpc: string
  readonly reason: string
}> {}

/** The attention level an utterance carries to each gateway. */
export interface AttentionByEnvironment {
  readonly personal: Attention
  readonly work: Attention
}

/**
 * What came of one utterance sent to every connected gateway:
 * - `Heard`: a gateway handled it (the first one that did, with the words it heard).
 * - `Ignored`: the gateways heard words and left them alone (not addressed to them).
 * - `NothingHeard`: no gateway heard words in it.
 * - `Failed`: every gateway failed (`reason` is the first one's).
 */
export type MicResult =
  | { readonly _tag: "Heard"; readonly environment: Environment; readonly text: string }
  | { readonly _tag: "Ignored" }
  | { readonly _tag: "NothingHeard"; readonly reason: string | null }
  | { readonly _tag: "Failed"; readonly reason: string }

const failedWith = (reason: string): MicResult => ({ _tag: "Failed", reason })

/** One gateway's answer from the transcription results its `OpenMic` stream carried. */
export const micResultOf = (environment: Environment, results: ReadonlyArray<SttResult>): MicResult => {
  let text = ""
  let ignored = false
  for (const result of results) {
    if (result.handled === false) ignored = true
    else if (result.text.trim().length > 0) text = result.text
  }
  if (text.length > 0) return { _tag: "Heard", environment, text }
  return ignored ? { _tag: "Ignored" } : { _tag: "NothingHeard", reason: null }
}

/**
 * The outcome once every gateway has answered: a gateway that handled it wins, a failed gateway
 * counts only when every gateway failed, and words left alone anywhere make it `Ignored`.
 */
export const combineMicResults = (results: ReadonlyArray<MicResult>): MicResult => {
  const heard = results.find((r) => r._tag === "Heard")
  if (heard !== undefined) return heard
  const answered = results.filter((r) => r._tag !== "Failed")
  if (answered.length === 0) {
    const failed = results.find((r) => r._tag === "Failed")
    return { _tag: "Failed", reason: failed?._tag === "Failed" ? failed.reason : "No gateway connected" }
  }
  if (answered.some((r) => r._tag === "Ignored")) return { _tag: "Ignored" }
  return answered.find((r) => r._tag === "NothingHeard") ?? { _tag: "NothingHeard", reason: null }
}

/** An open utterance on the gateways. */
export interface MicSession {
  /** The outcome: as soon as one gateway handles it, else once every gateway has answered. */
  readonly outcome: Effect.Effect<MicResult>
  /** Every gateway has answered (or failed). Close the session's scope after this, not before. */
  readonly settled: Effect.Effect<void>
}

export type GatewayCall =
  | {
    readonly _tag: "OpenMic"
    readonly sessionId: SessionId
    readonly attention: AttentionByEnvironment
  }
  | { readonly _tag: "PushAudio"; readonly sessionId: SessionId; readonly seq: number; readonly byteLength: number }
  | { readonly _tag: "CloseMic"; readonly sessionId: SessionId }
  | { readonly _tag: "SetPresence"; readonly presence: Presence }
  | {
    readonly _tag: "Speak"
    readonly environment: Environment
    readonly voice: string
    readonly lang: SpeakLang
    readonly text: string
  }
  | { readonly _tag: "ListSpeechHistory"; readonly environment: Environment }
  | { readonly _tag: "Resync" }

/** The languages `Speak` takes. */
export type SpeakLang = "en-us" | "en-gb"

export interface GatewayFakeHandle {
  readonly layer: Layer.Layer<GatewayClient>
  readonly emitEvent: (event: GatewayEvent) => Effect.Effect<void>
  /** Sets both environments to Connected (true) or Failed (false). */
  readonly setConnected: (status: GatewayConnectionStatus) => Effect.Effect<void>
  readonly setStatus: (status: GatewayStatus) => Effect.Effect<void>
  readonly calls: Effect.Effect<ReadonlyArray<GatewayCall>>
  readonly clearCalls: Effect.Effect<void>
  /** Every `configure` call, oldest first. */
  readonly configs: Effect.Effect<ReadonlyArray<GatewayConfig>>
  /**
   * What the next mic sessions' gateway answers when `CloseMic` arrives, as one gateway
   * (`environment`, Personal by default). Default: one empty result (nothing heard).
   */
  readonly setSttResults: (results: ReadonlyArray<SttResult>, environment?: Environment) => Effect.Effect<void>
  /** What `ListSpeechHistory` returns for an environment, or a failure reason. Default: no lines. */
  readonly setHistory: (environment: Environment, result: ReadonlyArray<Events.SpeechHistoryEntry> | string) => Effect.Effect<void>
  /** Makes `openMic` (no gateway can take it) or `closeMic` (the gateway failed) fail with `reason`; `null` clears it. */
  readonly failMic: (stage: "open" | "close", reason: string | null) => Effect.Effect<void>
  /** Holds each `openMic` until `gate` completes (a slow link); `null` lets them through. */
  readonly holdOpenMic: (gate: Effect.Effect<void> | null) => Effect.Effect<void>
  /**
   * Holds each gateway answer that `closeMic` gives until `gate` completes (a gateway routing
   * a follow-up before it answers); `null` answers at once.
   */
  readonly holdAnswers: (gate: Effect.Effect<void> | null) => Effect.Effect<void>
}

export interface GatewayLiveOptions {
  readonly clientId?: string | undefined
  /** The WebSocket implementation; the global `WebSocket` by default. Tests pass a fake. */
  readonly webSocketConstructor?: Layer.Layer<Socket.WebSocketConstructor> | undefined
  /** First reconnect delay; doubles per failure. Default 1 second. */
  readonly retryBase?: Duration.Input | undefined
  /** Longest reconnect delay. Default 15 seconds. */
  readonly retryMax?: Duration.Input | undefined
  /** How long to wait for a socket to open. Default 10 seconds. */
  readonly openTimeout?: Duration.Input | undefined
  /** How long the other gateways get after the first one answers an utterance. Default 5 seconds. */
  readonly outcomeGrace?: Duration.Input | undefined
  /** How long a gateway has to answer after the app returns to the foreground. Default 5 seconds. */
  readonly resyncTimeout?: Duration.Input | undefined
}

interface EnvClientEntry {
  readonly environment: Environment
  readonly client: RpcClient.FromGroup<typeof GatewayRpcs, unknown>
}

/** One gateway's part of an open utterance; `answer` completes with its result. */
interface MicRoute {
  readonly entry: EnvClientEntry
  readonly answer: Deferred.Deferred<MicResult>
  /**
   * Queues a call for this gateway only. Each gateway's calls run in order on their own fiber,
   * so a gateway that stops answering never holds back the other's audio or `CloseMic`.
   */
  readonly send: (call: Effect.Effect<void>) => Effect.Effect<void>
}

const messageOf = (value: unknown): string | undefined => {
  if (Predicate.isString(value)) return value.length > 0 ? value : undefined
  if (Predicate.hasProperty(value, "message") && Predicate.isString(value.message) && value.message.length > 0) {
    return value.message
  }
  return undefined
}

const stringProperty = (value: unknown, key: string): string | undefined =>
  Predicate.hasProperty(value, key) && Predicate.isString(value[key]) ? value[key] : undefined

const numberProperty = (value: unknown, key: string): number | undefined =>
  Predicate.hasProperty(value, key) && Predicate.isNumber(value[key]) ? value[key] : undefined

/**
 * Turns what a native WebSocket reports into something a person can act on.
 * React Native's error event carries no message; the close event's reason
 * does (for example "Received bad response code from server: 401.").
 */
export const friendlyReason = (text: string): string => {
  if (/\b40[13]\b|unauthori[sz]ed|forbidden/i.test(text)) {
    return "Token refused. Paste the pairing URL again"
  }
  if (/\b404\b|not found/i.test(text) && !/host/i.test(text)) {
    return "No gateway at that path. The URL should end in /rpc"
  }
  if (/hostname could not be found|ENOTFOUND|unknown host|nodename nor servname/i.test(text)) {
    return "Can't find that host"
  }
  if (/connection refused|ECONNREFUSED|could not connect to the server/i.test(text)) {
    return "Gateway isn't running or can't be reached"
  }
  if (/offline|network connection was lost|not connected to the internet/i.test(text)) {
    return "No network connection"
  }
  if (/certificate|ssl|tls/i.test(text)) {
    return "Secure connection failed (certificate)"
  }
  return text
}

/**
 * A short, human reason for a connection failure. Strips any `token=` value,
 * since native WebSocket errors can echo the URL. `closeReason` is the reason
 * of the socket's close event, which React Native fills in on a failed handshake.
 */
export const describeGatewayError = (error: unknown, closeReason?: string | undefined): string => {
  const reason = Predicate.hasProperty(error, "reason") && Predicate.isObject(error.reason) ? error.reason : error
  const tag = stringProperty(reason, "_tag")
  const cause = Predicate.hasProperty(reason, "cause") ? reason.cause : undefined
  let text: string
  switch (tag) {
    case "SocketOpenError":
      text = stringProperty(reason, "kind") === "Timeout"
        ? "Timed out connecting"
        : friendlyReason(messageOf(cause) ?? closeReason ?? "Could not connect")
      break
    case "SocketCloseError": {
      const code = numberProperty(reason, "code")
      const close = stringProperty(reason, "closeReason") || closeReason
      text = close
        ? friendlyReason(`Closed by gateway (${code}: ${close})`)
        : code === 1006
        ? "Connection dropped"
        : `Closed by gateway (${code})`
      break
    }
    case "SocketReadError":
      text = messageOf(cause) === "ping timeout" ? "Gateway stopped responding" : "Connection lost"
      break
    case "SocketWriteError":
      text = "Could not send to gateway"
      break
    case "GatewayUnavailable":
      text = `Gateway unavailable${stringProperty(reason, "reason") ? `: ${stringProperty(reason, "reason")}` : ""}`
      break
    default:
      text = friendlyReason(messageOf(reason) ?? messageOf(error) ?? closeReason ?? "Unknown error")
  }
  return redactTokens(text)
}

const callReason = (error: unknown): string =>
  stringProperty(error, "reason") ?? describeGatewayError(error)

const ENVIRONMENTS: ReadonlyArray<Environment> = ["personal", "work"]


const MIC_SAMPLE_RATE = 16_000

/** An agent as the other gateway sees it: data only. */
export const toPeerAgent = (agent: Agent): PeerAgent =>
  new PeerAgent({
    name: agent.persona.name,
    environment: agent.environment,
    title: agent.title,
    projectName: agent.projectName,
    status: agent.status,
    ...(agent.pending !== null ? { pendingSummary: agent.pending.summary } : {}),
    ...(agent.activity !== undefined ? { activity: agent.activity } : {}),
    ...(agent.task !== undefined ? { task: agent.task } : {})
  })

/**
 * After the first gateway answers without handling an utterance, the others get this long
 * before the outcome counts them as having heard nothing: a half-dead gateway (its socket
 * still looks open until the ping timeout) must not hold the app in Hearing.
 */
const OUTCOME_GRACE = "5 seconds"

/**
 * A gateway that never answers at all is let go after this long, so the session's scope (its
 * `OpenMic` calls) closes. Long enough for any real routing.
 */
const SETTLE_LIMIT = "60 seconds"

/**
 * Waits for each gateway's answer: the outcome resolves at the first `Heard`, else with every
 * answer combined, else `grace` after the first answer with the silent ones as `NothingHeard`.
 * `settled` waits for every real answer (a slow gateway may still be routing). Runs in the
 * caller's scope.
 */
const collectAnswers = (
  answers: ReadonlyArray<Deferred.Deferred<MicResult>>,
  grace: Duration.Input = OUTCOME_GRACE
) =>
  Effect.gen(function*() {
    const outcome = yield* Deferred.make<MicResult>()
    const settled = yield* Deferred.make<void>()
    const results: Array<MicResult | undefined> = answers.map(() => undefined)
    let answered = 0
    const nothingHeard: MicResult = { _tag: "NothingHeard", reason: null }
    const graceTimer = Effect.sleep(grace).pipe(
      Effect.andThen(Effect.suspend(() => Deferred.succeed(outcome, combineMicResults(results.map((r) => r ?? nothingHeard))))),
      Effect.forkScoped
    )
    yield* Effect.forEach(
      answers,
      (answer, i) =>
        Deferred.await(answer).pipe(
          Effect.flatMap((result) => {
            results[i] = result
            answered++
            if (result._tag === "Heard") return Deferred.succeed(outcome, result)
            if (answered === answers.length) {
              return Deferred.succeed(outcome, combineMicResults(results.filter((r) => r !== undefined)))
            }
            return answered === 1 ? graceTimer : Effect.void
          })
        ),
      { concurrency: "unbounded", discard: true }
    ).pipe(
      Effect.timeoutOption(SETTLE_LIMIT),
      Effect.andThen(Effect.suspend(() => Deferred.succeed(outcome, combineMicResults(results.map((r) => r ?? nothingHeard))))),
      Effect.andThen(Deferred.succeed(settled, undefined)),
      Effect.forkScoped
    )
    return { outcome: Deferred.await(outcome), settled: Deferred.await(settled) } satisfies MicSession
  })

type GatewayShape = Context.Service.Shape<typeof GatewayClient>

/**
 * Dual-environment (Personal + Work) Effect RPC WebSocket gateway client.
 * `configure` connects to zero, one or both gateway URLs at runtime, replacing
 * any earlier connections. Event streams from every configuration feed one
 * long-lived `events` stream. Each connection retries with backoff and reports
 * its state through `status`.
 *
 * The app is always listening and sends every utterance to every connected
 * gateway; each gateway decides whether it is its own to answer.
 */
export class GatewayClient extends Context.Service<GatewayClient, {
  /** Replaces the current connections. An empty config disconnects. */
  readonly configure: (config: GatewayConfig) => Effect.Effect<void>
  /** The current URLs, then each `configure`. */
  readonly config: Stream.Stream<GatewayConfig>
  /** The current status, then each change. */
  readonly status: Stream.Stream<GatewayStatus>
  readonly currentStatus: Effect.Effect<GatewayStatus>
  readonly events: Stream.Stream<GatewayEvent>
  /** Connected flags on each status change (no initial value). */
  readonly connections: Stream.Stream<GatewayConnectionStatus>
  /**
   * Opens an utterance on every connected gateway, each with its own `attention`, whether it
   * is the primary (Personal when connected, else Work), and the other gateway's agents as
   * peers. `pushAudio` and `closeMic` then reach all of them.
   *
   * It returns once every `OpenMic` request has been handed to its socket, so `pushAudio`
   * calls made afterwards reach the gateways after it. Closing the scope cancels the session
   * on every gateway. It fails only when no gateway is connected.
   *
   * The outcome does not wait on a gateway that stays silent: a few seconds after the first
   * gateway answered, the silent one counts as having heard nothing.
   */
  readonly openMic: (params: {
    readonly sessionId: SessionId
    readonly attention: AttentionByEnvironment
  }) => Effect.Effect<MicSession, GatewayCallError, Scope.Scope>
  /**
   * Sends audio of an open utterance to every gateway that has it, in order per gateway.
   * Returns once the audio is queued: one gateway's slow socket never holds back the other.
   */
  readonly pushAudio: (params: {
    readonly sessionId: SessionId
    readonly chunk: AudioChunk
  }) => Effect.Effect<void>
  /**
   * Ends an utterance on every gateway that has it, after the audio queued for it. Each gateway
   * transcribes and routes it inside its `CloseMic`; one that fails there counts as failed in
   * the outcome. Returns once queued, like `pushAudio`.
   */
  readonly closeMic: (params: { readonly sessionId: SessionId }) => Effect.Effect<void>
  /**
   * Tells every connected gateway how present the user is. Re-sent whenever a gateway
   * (re)subscribes. A gateway without `SetPresence` gets `SetHandsFree` instead.
   */
  readonly setPresence: (presence: Presence) => Effect.Effect<void>
  /**
   * Has one connected gateway say `text` in `voice` (`Speak`): its audio, as the gateway
   * synthesises it. For what the app itself must say, such as that it can't hear the user.
   */
  readonly speak: (params: {
    readonly environment: Environment
    readonly voice: string
    readonly lang: SpeakLang
    readonly text: string
  }) => Stream.Stream<AudioChunk, GatewayCallError>
  /**
   * The latest spoken lines of one gateway, oldest first (`ListSpeechHistory`).
   * A gateway without that RPC fails with a reason containing "Unknown request tag".
   */
  readonly listSpeechHistory: (
    environment: Environment,
    limit?: number
  ) => Effect.Effect<ReadonlyArray<Events.SpeechHistoryEntry>, GatewayCallError>
  /**
   * After the app comes back to the foreground: lists each connected
   * gateway's agents again (published as `AgentsSnapshot`), and reconnects at
   * once each gateway that doesn't answer or isn't connected (only that one).
   */
  readonly resync: Effect.Effect<void>
}>()("swa/GatewayClient") {
  static readonly makeFake = (): Effect.Effect<GatewayFakeHandle> =>
    Effect.gen(function*() {
      const eventPubSub = yield* PubSub.unbounded<GatewayEvent>()
      const connPubSub = yield* PubSub.sliding<GatewayConnectionStatus>(8)
      const statusRef = yield* SubscriptionRef.make<GatewayStatus>(UNCONFIGURED_STATUS)
      const configRef = yield* SubscriptionRef.make<GatewayConfig>({})
      const callsRef = yield* Ref.make<ReadonlyArray<GatewayCall>>([])
      const configsRef = yield* Ref.make<ReadonlyArray<GatewayConfig>>([])
      const sttRef = yield* Ref.make<{ readonly results: ReadonlyArray<SttResult>; readonly environment: Environment }>({
        results: [{ text: "", partial: false, durationMs: 0 }],
        environment: "personal"
      })
      const historyRef = yield* Ref.make<
        ReadonlyMap<Environment, ReadonlyArray<Events.SpeechHistoryEntry> | string>
      >(new Map())
      const micFailures = yield* Ref.make<{ readonly open: string | null; readonly close: string | null }>({
        open: null,
        close: null
      })
      const openMicGate = yield* Ref.make<Effect.Effect<void> | null>(null)
      const answerGate = yield* Ref.make<Effect.Effect<void> | null>(null)
      const micAnswers = yield* Ref.make<ReadonlyMap<SessionId, Deferred.Deferred<MicResult>>>(new Map())
      const record = (call: GatewayCall) => Ref.update(callsRef, (list) => [...list, call])

      const setStatus = (status: GatewayStatus) =>
        SubscriptionRef.set(statusRef, status).pipe(
          Effect.andThen(PubSub.publish(connPubSub, toConnectionStatus(status))),
          Effect.asVoid
        )

      const service: GatewayShape = {
        configure: (config) =>
          Ref.update(configsRef, (list) => [...list, config]).pipe(
            Effect.andThen(SubscriptionRef.set(configRef, config)),
            Effect.andThen(setStatus({
              personal: config.personalUrl ? { _tag: "Connecting", attempt: 0 } : NOT_SET,
              work: config.workUrl ? { _tag: "Connecting", attempt: 0 } : NOT_SET
            }))
          ),
        config: SubscriptionRef.changes(configRef),
        status: SubscriptionRef.changes(statusRef),
        currentStatus: SubscriptionRef.get(statusRef),
        events: Stream.fromPubSub(eventPubSub),
        connections: Stream.fromPubSub(connPubSub),
        openMic: ({ attention, sessionId }) =>
          Effect.gen(function*() {
            const gate = yield* Ref.get(openMicGate)
            if (gate !== null) yield* gate
            yield* record({ _tag: "OpenMic", sessionId, attention })
            const openFailure = (yield* Ref.get(micFailures)).open
            if (openFailure !== null) return yield* new GatewayCallError({ rpc: "OpenMic", reason: openFailure })
            const answer = yield* Deferred.make<MicResult>()
            yield* Ref.update(micAnswers, (m) => new Map(m).set(sessionId, answer))
            return yield* collectAnswers([answer])
          }),
        pushAudio: ({ chunk, sessionId }) =>
          record({ _tag: "PushAudio", sessionId, seq: chunk.seq, byteLength: chunk.pcm16.byteLength }),
        closeMic: ({ sessionId }) =>
          Effect.gen(function*() {
            yield* record({ _tag: "CloseMic", sessionId })
            const answer = (yield* Ref.get(micAnswers)).get(sessionId)
            if (answer === undefined) return
            const closeFailure = (yield* Ref.get(micFailures)).close
            const stt = yield* Ref.get(sttRef)
            const result = closeFailure !== null ? failedWith(closeFailure) : micResultOf(stt.environment, stt.results)
            const gate = yield* Ref.get(answerGate)
            if (gate === null) return yield* Deferred.succeed(answer, result)
            yield* gate.pipe(Effect.andThen(Deferred.succeed(answer, result)), Effect.forkDetach)
          }),
        setPresence: (presence) => record({ _tag: "SetPresence", presence }),
        speak: (params) =>
          Stream.unwrap(Effect.as(
            record({ _tag: "Speak", ...params }),
            Stream.make(new AudioChunk({ seq: 0, pcm16: new Uint8Array(24 * 200 * 2), sampleRate: 24_000, final: false }))
          )),
        listSpeechHistory: (environment) =>
          Effect.gen(function*() {
            yield* record({ _tag: "ListSpeechHistory", environment })
            const result = (yield* Ref.get(historyRef)).get(environment) ?? []
            if (Predicate.isString(result)) {
              return yield* new GatewayCallError({ rpc: "ListSpeechHistory", reason: result })
            }
            return result
          }),
        resync: record({ _tag: "Resync" })
      }

      return {
        layer: Layer.succeed(GatewayClient, service),
        emitEvent: (event) => PubSub.publish(eventPubSub, event).pipe(Effect.asVoid),
        setConnected: (status) =>
          setStatus({
            personal: status.personalConnected
              ? { _tag: "Connected" }
              : { _tag: "Failed", reason: "Disconnected", attempt: 1 },
            work: status.workConnected ? { _tag: "Connected" } : { _tag: "Failed", reason: "Disconnected", attempt: 1 }
          }),
        setStatus,
        calls: Ref.get(callsRef),
        clearCalls: Ref.set(callsRef, []),
        configs: Ref.get(configsRef),
        setSttResults: (results, environment = "personal") => Ref.set(sttRef, { results, environment }),
        setHistory: (environment, result) => Ref.update(historyRef, (m) => new Map(m).set(environment, result)),
        failMic: (stage, reason) =>
          Ref.update(micFailures, (f) => (stage === "open" ? { ...f, open: reason } : { ...f, close: reason })),
        holdOpenMic: (gate) => Ref.set(openMicGate, gate),
        holdAnswers: (gate) => Ref.set(answerGate, gate)
      }
    })

  static readonly layerFake: Layer.Layer<GatewayClient> = Layer.unwrap(
    Effect.map(GatewayClient.makeFake(), (handle) => handle.layer)
  )

  static readonly makeLive = (
    options: GatewayLiveOptions = {}
  ): Effect.Effect<GatewayShape, never, Scope.Scope> =>
    Effect.gen(function*() {
      const clientId = options.clientId ?? `swa-native-${yield* Clock.currentTimeMillis}`
      const retryBase = Duration.fromInputUnsafe(options.retryBase ?? "1 second")
      const retryMax = Duration.fromInputUnsafe(options.retryMax ?? "15 seconds")

      // The reason of each URL's last close event: React Native reports a
      // refused handshake ("...response code from server: 401.") only there.
      const closeReasons = new Map<string, string>()
      const webSocketConstructor = Layer.effect(
        Socket.WebSocketConstructor,
        Effect.gen(function*() {
          const make = yield* Socket.WebSocketConstructor
          return (url: string, protocols?: Socket.WebSocketConstructorOptions) => {
            const ws = make(url, protocols)
            ws.addEventListener("close", (event) => {
              if (Predicate.isString(event.reason) && event.reason.length > 0) closeReasons.set(url, event.reason)
            })
            ws.addEventListener("open", () => closeReasons.delete(url))
            return ws
          }
        })
      ).pipe(Layer.provide(options.webSocketConstructor ?? Socket.layerWebSocketConstructorGlobal))

      /** Each gateway's agents as last seen, for the other gateway's `peers`. */
      const agentsRef = yield* Ref.make<ReadonlyMap<Environment, ReadonlyMap<AgentId, Agent>>>(new Map())
      const statusRef = yield* SubscriptionRef.make<GatewayStatus>(UNCONFIGURED_STATUS)
      const configRef = yield* SubscriptionRef.make<GatewayConfig>({})
      const connPubSub = yield* PubSub.sliding<GatewayConnectionStatus>(8)
      const eventPubSub = yield* PubSub.unbounded<GatewayEvent>()
      const entriesRef = yield* Ref.make<ReadonlyArray<EnvClientEntry>>([])
      const micRoutes = yield* Ref.make<ReadonlyMap<SessionId, ReadonlyArray<MicRoute>>>(new Map())
      /** Presence as the app last set it; gateways forget it when a subscription ends. */
      const presenceRef = yield* Ref.make<Presence | null>(null)
      const envClientId = (environment: Environment) => `${clientId}-${environment}`
      const outcomeGrace = options.outcomeGrace ?? OUTCOME_GRACE
      const resyncTimeout = options.resyncTimeout ?? "5 seconds"
      /** Each environment's connection generation: updates from a replaced connection are ignored. */
      const generationRef = yield* Ref.make<Record<Environment, number>>({ personal: 0, work: 0 })
      /** Holds every connection of the current configuration. */
      const currentScopeRef = yield* Ref.make<Scope.Closeable | null>(null)
      /** Each environment's own connection, inside the configuration's scope. */
      const envScopes = new Map<Environment, Scope.Closeable>()
      const configureLock = yield* Semaphore.make(1)

      yield* Effect.addFinalizer(() =>
        Ref.get(currentScopeRef).pipe(
          Effect.flatMap((scope) => (scope === null ? Effect.void : Scope.close(scope, Exit.void)))
        )
      )

      /** Updates one environment's state, ignoring updates from a replaced configuration. */
      const updateEnv = (
        generation: number,
        environment: Environment,
        f: (current: EnvConnectionState) => EnvConnectionState
      ): Effect.Effect<void> =>
        Effect.gen(function*() {
          if ((yield* Ref.get(generationRef))[environment] !== generation) return
          const next = yield* SubscriptionRef.updateAndGet(statusRef, (s) =>
            environment === "personal" ? { ...s, personal: f(s.personal) } : { ...s, work: f(s.work) })
          yield* PubSub.publish(connPubSub, toConnectionStatus(next))
        })

      const attemptOf = (state: EnvConnectionState) =>
        state._tag === "Connecting" || state._tag === "Failed" ? state.attempt : 0

      const markFailed = (generation: number, environment: Environment, reason: string) =>
        updateEnv(generation, environment, (s) => ({ _tag: "Failed", reason, attempt: attemptOf(s) + 1 }))

      const indexEvent = (event: GatewayEvent): Effect.Effect<void> =>
        Ref.update(agentsRef, (all) => {
          switch (event._tag) {
            case "AgentsSnapshot":
              return new Map(all).set(event.environment, new Map(event.agents.map((a) => [a.id, a])))
            case "AgentUpdated":
            case "AgentWaiting": {
              const agent = event.agent
              const mine = new Map(all.get(agent.environment) ?? []).set(agent.id, agent)
              return new Map(all).set(agent.environment, mine)
            }
            default:
              return all
          }
        })

      const logFailure = (rpc: string) => (error: unknown) =>
        Effect.logWarning(`[gateway] ${rpc} failed: ${callReason(error)}`)

      /** `SetPresence`, or `SetHandsFree` for a gateway that predates it. */
      const pushPresence = (entry: EnvClientEntry, presence: Presence) => {
        const id = envClientId(entry.environment)
        return entry.client.SetPresence({ clientId: id, presence }).pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : entry.client.SetHandsFree({ clientId: id, enabled: presence !== "muted" }).pipe(
                Effect.asVoid,
                Effect.catchCause((fallback) =>
                  Cause.hasInterruptsOnly(fallback)
                    ? Effect.interrupt
                    : logFailure("SetPresence")(Cause.squash(fallback))
                )
              )
          )
        )
      }

      const connectEnv = (generation: number, environment: Environment, url: string, scope: Scope.Scope) =>
        Effect.gen(function*() {
          const hooks = Layer.succeed(RpcClient.ConnectionHooks, {
            onConnect: updateEnv(generation, environment, () => ({ _tag: "Connected" })),
            onDisconnect: updateEnv(generation, environment, (s) =>
              s._tag === "Connected" ? { _tag: "Failed", reason: "Connection lost", attempt: 1 } : s)
          })
          const protocolLayer = RpcClient.layerProtocolSocket({
            pingInterval: "10 seconds",
            pingTimeout: "15 seconds",
            retryTransientErrors: true,
            retryPolicy: Schedule.min([Schedule.exponential(retryBase, 2), Schedule.spaced(retryMax)]),
            onTransientError: (error) =>
              markFailed(generation, environment, describeGatewayError(error, closeReasons.get(url)))
          }).pipe(
            Layer.provide(Socket.layerWebSocket(url, { openTimeout: options.openTimeout ?? "10 seconds" })),
            Layer.provide(webSocketConstructor),
            Layer.provide(Layer.merge(RpcSerialization.layerNdjson, hooks))
          )
          const context = yield* Layer.buildWithScope(protocolLayer, scope)
          const client = yield* RpcClient.make(GatewayRpcs).pipe(
            Effect.provide(context),
            Scope.provide(scope)
          )
          const entry: EnvClientEntry = { environment, client }

          // Resubscribe whenever the event stream ends or fails (the socket
          // reconnects underneath), backing off while it keeps failing.
          const subscribeOnce = Effect.gen(function*() {
            const exit = yield* client.SubscribeEvents({ clientId: envClientId(environment) }).pipe(
              Stream.tap(indexEvent),
              // Each (re)subscription starts with a snapshot: tell this gateway the presence again.
              Stream.tap((event) =>
                event._tag === "AgentsSnapshot"
                  ? Effect.flatMap(Ref.get(presenceRef), (presence) =>
                    presence === null ? Effect.void : Effect.forkIn(pushPresence(entry, presence), scope))
                  : Effect.void
              ),
              Stream.runForEach((event) => PubSub.publish(eventPubSub, event)),
              Effect.exit
            )
            if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
              const reason = describeGatewayError(Cause.squash(exit.cause), closeReasons.get(url))
              yield* updateEnv(generation, environment, (s) =>
                s._tag === "Connected" ? s : { _tag: "Failed", reason, attempt: attemptOf(s) + 1 })
              return yield* Effect.fail(reason)
            }
          })
          yield* subscribeOnce.pipe(
            // A stream that ended cleanly (gateway restart) resubscribes after the base delay.
            Effect.andThen(Effect.sleep(retryBase)),
            Effect.retry(Schedule.min([Schedule.exponential(retryBase, 2), Schedule.spaced(retryMax)])),
            Effect.forever,
            Effect.forkIn(scope)
          )
          return entry
        })

      const bumpGeneration = (environment: Environment) =>
        Ref.modify(generationRef, (g): [number, Record<Environment, number>] => {
          const next = g[environment] + 1
          return [next, { ...g, [environment]: next }]
        })

      /** Sets one environment's state as the current connection's (no generation check). */
      const setEnv = (environment: Environment, state: EnvConnectionState) =>
        SubscriptionRef.updateAndGet(statusRef, (s) => ({ ...s, [environment]: state })).pipe(
          Effect.flatMap((next) => PubSub.publish(connPubSub, toConnectionStatus(next))),
          Effect.asVoid
        )

      /** Connects one environment in its own scope under `parent`; `null` when that failed at once. */
      const startEnv = (parent: Scope.Scope, environment: Environment, url: string) =>
        Effect.gen(function*() {
          const generation = yield* bumpGeneration(environment)
          const scope = yield* Scope.fork(parent)
          envScopes.set(environment, scope)
          const exit = yield* Effect.exit(connectEnv(generation, environment, url, scope))
          if (Exit.isSuccess(exit)) return exit.value
          yield* markFailed(generation, environment, describeGatewayError(Cause.squash(exit.cause)))
          return null
        })

      /** Entries in the primary's order: Personal first. */
      const byEnvironment = (entries: ReadonlyArray<EnvClientEntry>) =>
        ENVIRONMENTS.flatMap((env) => entries.filter((e) => e.environment === env))

      const configure = (config: GatewayConfig): Effect.Effect<void> =>
        configureLock.withPermits(1)(
          Effect.gen(function*() {
            for (const environment of ENVIRONMENTS) yield* bumpGeneration(environment)
            const previous = yield* Ref.getAndSet(currentScopeRef, null)
            yield* Ref.set(entriesRef, [])
            yield* Ref.set(micRoutes, new Map())
            closeReasons.clear()
            envScopes.clear()
            if (previous !== null) yield* Scope.close(previous, Exit.void)
            yield* Ref.set(agentsRef, new Map())

            const urls: Record<Environment, string | null> = {
              personal: config.personalUrl || null,
              work: config.workUrl || null
            }
            const initial: GatewayStatus = {
              personal: urls.personal ? { _tag: "Connecting", attempt: 0 } : NOT_SET,
              work: urls.work ? { _tag: "Connecting", attempt: 0 } : NOT_SET
            }
            yield* SubscriptionRef.set(statusRef, initial)
            yield* PubSub.publish(connPubSub, toConnectionStatus(initial))

            const scope = yield* Scope.make()
            yield* Ref.set(currentScopeRef, scope)
            const entries: Array<EnvClientEntry> = []
            for (const environment of ENVIRONMENTS) {
              const url = urls[environment]
              if (url === null) continue
              const entry = yield* startEnv(scope, environment, url)
              if (entry !== null) entries.push(entry)
            }
            yield* Ref.set(entriesRef, entries)
            yield* SubscriptionRef.set(configRef, { personalUrl: urls.personal, workUrl: urls.work })
          })
        )

      /**
       * Replaces one environment's connection with a fresh one; the other environment's
       * connection, and everything on it, goes on untouched.
       */
      const reconnectEnv = (environment: Environment): Effect.Effect<void> =>
        configureLock.withPermits(1)(
          Effect.gen(function*() {
            const parent = yield* Ref.get(currentScopeRef)
            const config = yield* SubscriptionRef.get(configRef)
            const url = environment === "personal" ? config.personalUrl : config.workUrl
            if (parent === null || !url) return
            // The old connection's hooks report nothing from here on.
            yield* bumpGeneration(environment)
            yield* Ref.update(entriesRef, (entries) => entries.filter((e) => e.environment !== environment))
            const previous = envScopes.get(environment)
            envScopes.delete(environment)
            closeReasons.delete(url)
            if (previous !== undefined) yield* Scope.close(previous, Exit.void)
            yield* setEnv(environment, { _tag: "Connecting", attempt: 0 })
            const entry = yield* startEnv(parent, environment, url)
            if (entry !== null) yield* Ref.update(entriesRef, (entries) => byEnvironment([...entries, entry]))
          })
        )

      /** Entries whose socket is open (Personal first), so a call never waits on a dead gateway. */
      const connectedEntries = Effect.gen(function*() {
        const entries = yield* Ref.get(entriesRef)
        const status = yield* SubscriptionRef.get(statusRef)
        return entries.filter((e) => status[e.environment]._tag === "Connected")
      })

      const onEach = (rpc: string, f: (entry: EnvClientEntry) => Effect.Effect<unknown, unknown>) =>
        connectedEntries.pipe(
          Effect.flatMap((entries) =>
            Effect.forEach(entries, (entry) => f(entry).pipe(Effect.catch(logFailure(rpc)), Effect.asVoid), {
              concurrency: "unbounded",
              discard: true
            })
          )
        )

      const routesOf = (sessionId: SessionId) =>
        Effect.map(Ref.get(micRoutes), (routes) => routes.get(sessionId) ?? [])

      const service: GatewayShape = {
        configure,
        config: SubscriptionRef.changes(configRef),
        status: SubscriptionRef.changes(statusRef),
        currentStatus: SubscriptionRef.get(statusRef),
        events: Stream.fromPubSub(eventPubSub),
        connections: Stream.fromPubSub(connPubSub),
        openMic: ({ attention, sessionId }) =>
          Effect.gen(function*() {
            const entries = yield* connectedEntries
            if (entries.length === 0) {
              return yield* new GatewayCallError({ rpc: "OpenMic", reason: "No gateway connected" })
            }
            const primary = entries[0]!.environment
            const agents = yield* Ref.get(agentsRef)
            const routes: Array<MicRoute> = []
            for (const entry of entries) {
              const answer = yield* Deferred.make<MicResult>()
              const calls = yield* Queue.unbounded<Effect.Effect<void>>()
              yield* Queue.take(calls).pipe(Effect.flatten, Effect.forever, Effect.forkScoped)
              routes.push({ entry, answer, send: (call) => Queue.offer(calls, call).pipe(Effect.asVoid) })
              const peers = entries
                .filter((other) => other.environment !== entry.environment)
                .flatMap((other) => [...(agents.get(other.environment)?.values() ?? [])].map(toPeerAgent))
              // `asQueue` sends the request now (not when the stream is first
              // pulled), so the session exists on the gateway before any audio.
              const results = yield* entry.client.OpenMic(
                {
                  sessionId,
                  focusAgentId: null,
                  handsFree: true,
                  clientId: envClientId(entry.environment),
                  attention: attention[entry.environment],
                  primary: entry.environment === primary,
                  peers
                },
                { asQueue: true }
              )
              yield* Stream.fromQueue(results).pipe(
                Stream.runCollect,
                Effect.map((collected) => micResultOf(entry.environment, Array.from(collected))),
                Effect.catchCause((cause): Effect.Effect<MicResult> =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.interrupt
                    : Effect.succeed(failedWith(callReason(Cause.squash(cause))))
                ),
                Effect.flatMap((result) => Deferred.succeed(answer, result)),
                Effect.forkScoped
              )
            }
            yield* Ref.update(micRoutes, (all) => new Map(all).set(sessionId, routes))
            yield* Effect.addFinalizer(() =>
              Ref.update(micRoutes, (all) => {
                const next = new Map(all)
                next.delete(sessionId)
                return next
              })
            )
            return yield* collectAnswers(routes.map((r) => r.answer), outcomeGrace)
          }),
        // Both return once the call is queued for each gateway: a gateway that stops answering
        // holds back only its own later calls.
        pushAudio: ({ chunk, sessionId }) =>
          routesOf(sessionId).pipe(
            Effect.flatMap((routes) =>
              Effect.forEach(
                routes,
                ({ entry, send }) =>
                  send(entry.client.PushAudio({ sessionId, chunk }).pipe(Effect.catch(logFailure("PushAudio")), Effect.asVoid)),
                { discard: true }
              )
            )
          ),
        closeMic: ({ sessionId }) =>
          routesOf(sessionId).pipe(
            Effect.flatMap((routes) =>
              Effect.forEach(
                routes,
                ({ answer, entry, send }) =>
                  send(entry.client.CloseMic({ sessionId }).pipe(
                    Effect.asVoid,
                    // The gateway routes what it heard inside CloseMic: a failure there means it
                    // will not answer, unless it already handled the words.
                    Effect.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause)
                        ? Effect.interrupt
                        : logFailure("CloseMic")(Cause.squash(cause)).pipe(
                          Effect.andThen(Deferred.succeed(answer, failedWith(callReason(Cause.squash(cause))))),
                          Effect.asVoid
                        )
                    )
                  )),
                { discard: true }
              )
            )
          ),
        listSpeechHistory: (environment, limit) =>
          Effect.gen(function*() {
            const entries = yield* connectedEntries
            const entry = entries.find((e) => e.environment === environment)
            if (entry === undefined) {
              return yield* new GatewayCallError({ rpc: "ListSpeechHistory", reason: "No gateway connected" })
            }
            return yield* entry.client.ListSpeechHistory(limit === undefined ? {} : { limit }).pipe(
              // An older gateway answers an unknown RPC with a defect, not a typed error.
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.fail(
                    new GatewayCallError({ rpc: "ListSpeechHistory", reason: callReason(Cause.squash(cause)) })
                  )
              )
            )
          }),
        setPresence: (presence) =>
          Ref.set(presenceRef, presence).pipe(
            Effect.andThen(onEach("SetPresence", (entry) => pushPresence(entry, presence)))
          ),
        speak: ({ environment, ...payload }) =>
          Stream.unwrap(Effect.map(connectedEntries, (entries) => {
            const entry = entries.find((e) => e.environment === environment)
            if (entry === undefined) {
              return Stream.fail(new GatewayCallError({ rpc: "Speak", reason: "No gateway connected" }))
            }
            return entry.client.Speak(payload).pipe(
              // An older gateway answers an unknown RPC with a defect, not a typed error.
              Stream.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Stream.fromEffect(Effect.interrupt)
                  : Stream.fail(new GatewayCallError({ rpc: "Speak", reason: callReason(Cause.squash(cause)) }))
              )
            )
          })),
        resync: Effect.gen(function*() {
          const config = yield* SubscriptionRef.get(configRef)
          const configured = ENVIRONMENTS.filter((env) => (env === "personal" ? config.personalUrl : config.workUrl))
          if (configured.length === 0) return
          const status = yield* SubscriptionRef.get(statusRef)
          const entries = yield* Ref.get(entriesRef)
          // A socket the OS froze in the background can look open: ask each gateway something.
          const answered = yield* Effect.forEach(
            configured,
            (environment) => {
              const entry = entries.find((e) => e.environment === environment)
              return entry === undefined || status[environment]._tag !== "Connected"
                ? Effect.succeed(false)
                : entry.client.ListAgents(void 0).pipe(
                  Effect.timeout(resyncTimeout),
                  Effect.flatMap((agents) => {
                    const snapshot: GatewayEvent = { _tag: "AgentsSnapshot", environment, agents }
                    return indexEvent(snapshot).pipe(Effect.andThen(PubSub.publish(eventPubSub, snapshot)))
                  }),
                  Effect.as(true),
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.interrupt
                      : logFailure("ListAgents (resync)")(Cause.squash(cause)).pipe(Effect.as(false))
                  )
                )
            },
            { concurrency: "unbounded" }
          )
          const down = configured.filter((_, i) => !answered[i])
          if (down.length === 0) return
          // Reconnect now rather than at the end of a long backoff: only the gateways that did not
          // answer, so speech and utterances on the other one go on.
          yield* Effect.logInfo(`[gateway] back in the foreground with ${down.join(" and ")} down: reconnecting`)
          yield* Effect.forEach(down, reconnectEnv, { discard: true })
        })
      }

      return service
    })

  /** The runtime-switchable live client. It starts with no gateway until `configure` runs. */
  static readonly layerLive = (options: GatewayLiveOptions = {}): Layer.Layer<GatewayClient> =>
    Layer.effect(GatewayClient, GatewayClient.makeLive(options))
}

/** Joins captured PCM chunks into one 16 kHz chunk for `PushAudio`. */
export const joinPcm = (seq: number, parts: ReadonlyArray<Uint8Array>): AudioChunk => {
  const total = parts.reduce((n, p) => n + p.byteLength, 0)
  const pcm16 = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    pcm16.set(part, offset)
    offset += part.byteLength
  }
  return new AudioChunk({ seq, pcm16, sampleRate: MIC_SAMPLE_RATE, final: false })
}
