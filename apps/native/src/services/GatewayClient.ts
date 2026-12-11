import {
  type ActionReceipt,
  type Agent,
  type AgentId,
  AudioChunk,
  type Environment,
  type GatewayEvent,
  GatewayRpcs,
  type SessionId,
  type SttResult
} from "@swa/protocol"
import {
  Cause,
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Exit,
  Layer,
  Predicate,
  PubSub,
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

export interface RespondPendingParams {
  readonly agentId: AgentId
  readonly requestId: string
  readonly kind: "approval" | "user_input"
  readonly decision: "accept" | "decline"
  readonly answer: string | null
  readonly heardText: string
}

export type GatewayCall =
  | {
    readonly _tag: "OpenMic"
    readonly sessionId: SessionId
    readonly focusAgentId: AgentId | null
    readonly handsFree: boolean
  }
  | { readonly _tag: "PushAudio"; readonly sessionId: SessionId; readonly seq: number; readonly byteLength: number }
  | { readonly _tag: "CloseMic"; readonly sessionId: SessionId }
  | { readonly _tag: "SendSpokenText"; readonly text: string; readonly focusAgentId: AgentId | null }
  | { readonly _tag: "RequestMore"; readonly agentId: AgentId | null }
  | { readonly _tag: "HearWaiting"; readonly agentId: AgentId }
  | { readonly _tag: "Interrupt"; readonly agentId: AgentId | null; readonly interruptThread: boolean }
  | ({ readonly _tag: "RespondPending" } & RespondPendingParams)
  | { readonly _tag: "SetHandsFree"; readonly enabled: boolean }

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
  /** What the next mic sessions' `OpenMic` streams return when `CloseMic` arrives. Default: one empty result. */
  readonly setSttResults: (results: ReadonlyArray<SttResult>) => Effect.Effect<void>
  /** The receipt `RespondPending` returns, or a failure reason. */
  readonly setRespondResult: (result: ActionReceipt | string) => Effect.Effect<void>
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
}

interface EnvClientEntry {
  readonly environment: Environment
  readonly client: RpcClient.FromGroup<typeof GatewayRpcs, unknown>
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

type GatewayShape = Context.Service.Shape<typeof GatewayClient>

/**
 * Dual-environment (Personal + Work) Effect RPC WebSocket gateway client.
 * `configure` connects to zero, one or both gateway URLs at runtime, replacing
 * any earlier connections. Event streams from every configuration feed one
 * long-lived `events` stream. Each connection retries with backoff and reports
 * its state through `status`.
 */
export class GatewayClient extends Context.Service<GatewayClient, {
  /** Replaces the current connections. An empty config disconnects. */
  readonly configure: (config: GatewayConfig) => Effect.Effect<void>
  /** The current URLs, then each `configure`. */
  readonly config: Stream.Stream<GatewayConfig>
  /** The current status, then each change. */
  readonly status: Stream.Stream<GatewayStatus>
  readonly currentStatus: Effect.Effect<GatewayStatus>
  readonly listAgents: Effect.Effect<ReadonlyArray<Agent>>
  readonly events: Stream.Stream<GatewayEvent>
  /** Connected flags on each status change (no initial value). */
  readonly connections: Stream.Stream<GatewayConnectionStatus>
  /**
   * Opens a mic session on one gateway (the focused agent's, else the first
   * connected one) and pins the session to it, so `pushAudio` and `closeMic`
   * reach the same gateway. The stream carries the transcription once
   * `closeMic` runs, then ends.
   */
  readonly openMic: (params: {
    readonly sessionId: SessionId
    readonly focusAgentId: AgentId | null
    readonly handsFree: boolean
  }) => Effect.Effect<Stream.Stream<SttResult, GatewayCallError>>
  readonly pushAudio: (params: {
    readonly sessionId: SessionId
    readonly chunk: AudioChunk
  }) => Effect.Effect<void>
  readonly closeMic: (params: { readonly sessionId: SessionId }) => Effect.Effect<void>
  readonly sendSpokenText: (params: {
    readonly text: string
    readonly focusAgentId: AgentId | null
  }) => Effect.Effect<void>
  readonly requestMore: (agentId: AgentId | null) => Effect.Effect<void>
  readonly hearWaiting: (agentId: AgentId) => Effect.Effect<void>
  readonly interrupt: (params: {
    readonly agentId: AgentId | null
    readonly interruptThread: boolean
  }) => Effect.Effect<void>
  /** Approves, declines or answers an agent's pending request on its own gateway. */
  readonly respondPending: (params: RespondPendingParams) => Effect.Effect<ActionReceipt, GatewayCallError>
  /**
   * Tells every connected gateway whether hands-free is on, so agent updates
   * are spoken at once. Gateways learn it from `OpenMic` too.
   */
  readonly setHandsFree: (enabled: boolean) => Effect.Effect<void>
}>()("swa/GatewayClient") {
  static readonly makeFake = (): Effect.Effect<GatewayFakeHandle> =>
    Effect.gen(function*() {
      const eventPubSub = yield* PubSub.unbounded<GatewayEvent>()
      const connPubSub = yield* PubSub.sliding<GatewayConnectionStatus>(8)
      const statusRef = yield* SubscriptionRef.make<GatewayStatus>(UNCONFIGURED_STATUS)
      const configRef = yield* SubscriptionRef.make<GatewayConfig>({})
      const callsRef = yield* Ref.make<ReadonlyArray<GatewayCall>>([])
      const configsRef = yield* Ref.make<ReadonlyArray<GatewayConfig>>([])
      const sttRef = yield* Ref.make<ReadonlyArray<SttResult>>([{ text: "", partial: false, durationMs: 0 }])
      const respondRef = yield* Ref.make<ActionReceipt | string>("No receipt configured")
      const micResults = yield* Ref.make<ReadonlyMap<SessionId, PubSub.PubSub<SttResult | null>>>(new Map())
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
        listAgents: Effect.succeed([]),
        events: Stream.fromPubSub(eventPubSub),
        connections: Stream.fromPubSub(connPubSub),
        openMic: ({ focusAgentId, handsFree, sessionId }) =>
          Effect.gen(function*() {
            yield* record({ _tag: "OpenMic", sessionId, focusAgentId, handsFree })
            const results = yield* PubSub.unbounded<SttResult | null>({ replay: 16 })
            yield* Ref.update(micResults, (m) => new Map(m).set(sessionId, results))
            return Stream.fromPubSub(results).pipe(
              Stream.takeWhile((r): r is SttResult => r !== null)
            )
          }),
        pushAudio: ({ chunk, sessionId }) =>
          record({ _tag: "PushAudio", sessionId, seq: chunk.seq, byteLength: chunk.pcm16.byteLength }),
        closeMic: ({ sessionId }) =>
          Effect.gen(function*() {
            yield* record({ _tag: "CloseMic", sessionId })
            const results = (yield* Ref.get(micResults)).get(sessionId)
            if (results === undefined) return
            for (const result of yield* Ref.get(sttRef)) yield* PubSub.publish(results, result)
            yield* PubSub.publish(results, null)
          }),
        sendSpokenText: ({ focusAgentId, text }) => record({ _tag: "SendSpokenText", text, focusAgentId }),
        requestMore: (agentId) => record({ _tag: "RequestMore", agentId }),
        hearWaiting: (agentId) => record({ _tag: "HearWaiting", agentId }),
        interrupt: ({ agentId, interruptThread }) => record({ _tag: "Interrupt", agentId, interruptThread }),
        respondPending: (params) =>
          Effect.gen(function*() {
            yield* record({ _tag: "RespondPending", ...params })
            const result = yield* Ref.get(respondRef)
            if (Predicate.isString(result)) {
              return yield* new GatewayCallError({ rpc: "RespondPending", reason: result })
            }
            return result
          }),
        setHandsFree: (enabled) => record({ _tag: "SetHandsFree", enabled })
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
        setSttResults: (results) => Ref.set(sttRef, results),
        setRespondResult: (result) => Ref.set(respondRef, result)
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

      const agentEnvMap = yield* Ref.make<ReadonlyMap<AgentId, Environment>>(new Map())
      const statusRef = yield* SubscriptionRef.make<GatewayStatus>(UNCONFIGURED_STATUS)
      const configRef = yield* SubscriptionRef.make<GatewayConfig>({})
      const connPubSub = yield* PubSub.sliding<GatewayConnectionStatus>(8)
      const eventPubSub = yield* PubSub.unbounded<GatewayEvent>()
      const entriesRef = yield* Ref.make<ReadonlyArray<EnvClientEntry>>([])
      const micRoutes = yield* Ref.make<ReadonlyMap<SessionId, EnvClientEntry>>(new Map())
      /** Hands-free as the app last set it; gateways forget it when a subscription ends. */
      const handsFreeRef = yield* Ref.make(false)
      const envClientId = (environment: Environment) => `${clientId}-${environment}`
      const generationRef = yield* Ref.make(0)
      const currentScopeRef = yield* Ref.make<Scope.Closeable | null>(null)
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
          if ((yield* Ref.get(generationRef)) !== generation) return
          const next = yield* SubscriptionRef.updateAndGet(statusRef, (s) =>
            environment === "personal" ? { ...s, personal: f(s.personal) } : { ...s, work: f(s.work) })
          yield* PubSub.publish(connPubSub, toConnectionStatus(next))
        })

      const attemptOf = (state: EnvConnectionState) =>
        state._tag === "Connecting" || state._tag === "Failed" ? state.attempt : 0

      const markFailed = (generation: number, environment: Environment, reason: string) =>
        updateEnv(generation, environment, (s) => ({ _tag: "Failed", reason, attempt: attemptOf(s) + 1 }))

      const indexAgents = (agents: ReadonlyArray<Agent>) =>
        Ref.update(agentEnvMap, (prev) => {
          const next = new Map(prev)
          for (const agent of agents) next.set(agent.id, agent.environment)
          return next
        })

      const indexEvent = (event: GatewayEvent): Effect.Effect<void> => {
        if (event._tag === "AgentsSnapshot") return indexAgents(event.agents)
        if (event._tag === "AgentUpdated" || event._tag === "AgentWaiting") return indexAgents([event.agent])
        return Effect.void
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

          // Resubscribe whenever the event stream ends or fails (the socket
          // reconnects underneath), backing off while it keeps failing.
          const subscribeOnce = Effect.gen(function*() {
            const exit = yield* client.SubscribeEvents({ clientId: envClientId(environment) }).pipe(
              Stream.tap(indexEvent),
              // Each (re)subscription starts with a snapshot: tell this gateway hands-free is still on.
              Stream.tap((event) =>
                event._tag === "AgentsSnapshot"
                  ? Effect.flatMap(Ref.get(handsFreeRef), (on) =>
                    on
                      ? Effect.forkIn(
                        client.SetHandsFree({ clientId: envClientId(environment), enabled: true }).pipe(
                          Effect.catch((error) => Effect.logWarning(`[gateway] SetHandsFree failed: ${callReason(error)}`))
                        ),
                        scope
                      )
                      : Effect.void)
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
          return { environment, client } satisfies EnvClientEntry
        })

      const configure = (config: GatewayConfig): Effect.Effect<void> =>
        configureLock.withPermits(1)(
          Effect.gen(function*() {
            const generation = yield* Ref.updateAndGet(generationRef, (n) => n + 1)
            const previous = yield* Ref.getAndSet(currentScopeRef, null)
            yield* Ref.set(entriesRef, [])
            yield* Ref.set(micRoutes, new Map())
            if (previous !== null) yield* Scope.close(previous, Exit.void)
            yield* Ref.set(agentEnvMap, new Map())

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
              const exit = yield* Effect.exit(connectEnv(generation, environment, url, scope))
              if (Exit.isSuccess(exit)) {
                entries.push(exit.value)
              } else {
                yield* markFailed(generation, environment, describeGatewayError(Cause.squash(exit.cause)))
              }
            }
            yield* Ref.set(entriesRef, entries)
            yield* SubscriptionRef.set(configRef, { personalUrl: urls.personal, workUrl: urls.work })
          })
        )

      /** Entries whose socket is open, so a call never waits on a dead gateway. */
      const connectedEntries = Effect.gen(function*() {
        const entries = yield* Ref.get(entriesRef)
        const status = yield* SubscriptionRef.get(statusRef)
        return entries.filter((e) => status[e.environment]._tag === "Connected")
      })

      const resolveEntry = (agentId: AgentId | null): Effect.Effect<EnvClientEntry | undefined> =>
        Effect.gen(function*() {
          const entries = yield* connectedEntries
          if (entries.length === 0) return undefined
          if (agentId !== null) {
            const env = (yield* Ref.get(agentEnvMap)).get(agentId)
            const match = env === undefined ? undefined : entries.find((e) => e.environment === env)
            if (match !== undefined) return match
          }
          return entries[0]
        })

      const logFailure = (rpc: string) => (error: unknown) =>
        Effect.logWarning(`[gateway] ${rpc} failed: ${callReason(error)}`)

      const onEach = (rpc: string, f: (entry: EnvClientEntry) => Effect.Effect<unknown, unknown>) =>
        connectedEntries.pipe(
          Effect.flatMap((entries) =>
            Effect.forEach(entries, (entry) => f(entry).pipe(Effect.catch(logFailure(rpc)), Effect.asVoid), {
              concurrency: "unbounded",
              discard: true
            })
          )
        )

      const onOne = (
        rpc: string,
        agentId: AgentId | null,
        f: (entry: EnvClientEntry) => Effect.Effect<unknown, unknown>
      ) =>
        resolveEntry(agentId).pipe(
          Effect.flatMap((entry) =>
            entry === undefined
              ? Effect.logWarning(`[gateway] ${rpc} skipped: no gateway connected`)
              : f(entry).pipe(Effect.catch(logFailure(rpc)), Effect.asVoid)
          )
        )

      const micEntry = (sessionId: SessionId) =>
        Effect.map(Ref.get(micRoutes), (routes) => routes.get(sessionId))

      const service: GatewayShape = {
        configure,
        config: SubscriptionRef.changes(configRef),
        status: SubscriptionRef.changes(statusRef),
        currentStatus: SubscriptionRef.get(statusRef),
        listAgents: connectedEntries.pipe(
          Effect.flatMap((entries) =>
            Effect.forEach(
              entries,
              (entry) =>
                entry.client.ListAgents(void 0).pipe(
                  Effect.tap(indexAgents),
                  Effect.catch(() => Effect.succeed<ReadonlyArray<Agent>>([]))
                ),
              { concurrency: "unbounded" }
            )
          ),
          Effect.map((lists) => lists.flat())
        ),
        events: Stream.fromPubSub(eventPubSub),
        connections: Stream.fromPubSub(connPubSub),
        openMic: ({ focusAgentId, handsFree, sessionId }) =>
          Effect.gen(function*() {
            const entry = yield* resolveEntry(focusAgentId)
            if (entry === undefined) {
              return Stream.fail(new GatewayCallError({ rpc: "OpenMic", reason: "No gateway connected" }))
            }
            yield* Ref.update(micRoutes, (routes) => new Map(routes).set(sessionId, entry))
            return entry.client.OpenMic({ sessionId, focusAgentId, handsFree, clientId: envClientId(entry.environment) }).pipe(
              Stream.mapError((error) => new GatewayCallError({ rpc: "OpenMic", reason: callReason(error) }))
            )
          }),
        pushAudio: ({ chunk, sessionId }) =>
          micEntry(sessionId).pipe(
            Effect.flatMap((entry) =>
              entry === undefined
                ? Effect.void
                : entry.client.PushAudio({ sessionId, chunk }).pipe(Effect.catch(logFailure("PushAudio")))
            )
          ),
        closeMic: ({ sessionId }) =>
          micEntry(sessionId).pipe(
            Effect.flatMap((entry) =>
              entry === undefined
                ? Effect.void
                : entry.client.CloseMic({ sessionId }).pipe(Effect.catch(logFailure("CloseMic")))
            ),
            Effect.ensuring(Ref.update(micRoutes, (routes) => {
              const next = new Map(routes)
              next.delete(sessionId)
              return next
            }))
          ),
        sendSpokenText: ({ focusAgentId, text }) =>
          onOne("SendSpokenText", focusAgentId, (entry) => entry.client.SendSpokenText({ text, focusAgentId })),
        requestMore: (agentId) => onOne("RequestMore", agentId, (entry) => entry.client.RequestMore({ agentId })),
        hearWaiting: (agentId) => onOne("HearWaiting", agentId, (entry) => entry.client.HearWaiting({ agentId })),
        interrupt: ({ agentId, interruptThread }) =>
          onEach("Interrupt", (entry) => entry.client.Interrupt({ agentId, interruptThread })),
        respondPending: (params) =>
          resolveEntry(params.agentId).pipe(
            Effect.flatMap((entry) =>
              entry === undefined
                ? Effect.fail(new GatewayCallError({ rpc: "RespondPending", reason: "No gateway connected" }))
                : entry.client.RespondPending(params).pipe(
                  Effect.mapError((error) => new GatewayCallError({ rpc: "RespondPending", reason: callReason(error) }))
                )
            )
          ),
        setHandsFree: (enabled) =>
          Ref.set(handsFreeRef, enabled).pipe(
            Effect.andThen(onEach("SetHandsFree", (entry) =>
              entry.client.SetHandsFree({ clientId: envClientId(entry.environment), enabled })))
          )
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
