import {
  type Agent,
  type AgentId,
  type AudioChunk,
  type Environment,
  type GatewayEvent,
  GatewayRpcs,
  type SessionId,
  type SttResult
} from "@swa/protocol"
import {
  Cause,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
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

export type GatewayCall =
  | { readonly _tag: "OpenMic"; readonly sessionId: SessionId; readonly focusAgentId: AgentId | null; readonly handsFree: boolean }
  | { readonly _tag: "PushAudio"; readonly sessionId: SessionId; readonly seq: number }
  | { readonly _tag: "CloseMic"; readonly sessionId: SessionId }
  | { readonly _tag: "SendSpokenText"; readonly text: string; readonly focusAgentId: AgentId | null }
  | { readonly _tag: "RequestMore"; readonly agentId: AgentId | null }
  | { readonly _tag: "HearWaiting"; readonly agentId: AgentId }
  | { readonly _tag: "Interrupt"; readonly agentId: AgentId | null; readonly interruptThread: boolean }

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

const describeCause = (cause: unknown): string | undefined => {
  if (typeof cause === "string" && cause.length > 0) return cause
  if (cause !== null && typeof cause === "object") {
    const message = (cause as { readonly message?: unknown }).message
    if (typeof message === "string" && message.length > 0) return message
  }
  return undefined
}

/**
 * A short, human reason for a connection failure. Strips any `token=` value,
 * since native WebSocket errors can echo the URL.
 */
export const describeGatewayError = (error: unknown): string => {
  const reason = (error as { readonly reason?: unknown } | null)?.reason ?? error
  const tagged = reason as {
    readonly _tag?: string
    readonly kind?: string
    readonly cause?: unknown
    readonly code?: number
    readonly closeReason?: string
  } | null
  let text: string
  switch (tagged?._tag) {
    case "SocketOpenError":
      text = tagged.kind === "Timeout"
        ? "Timed out connecting"
        : describeCause(tagged.cause) ?? "Could not connect"
      break
    case "SocketCloseError":
      text = tagged.closeReason
        ? `Closed by gateway (${tagged.code}: ${tagged.closeReason})`
        : tagged.code === 1006
        ? "Connection dropped"
        : `Closed by gateway (${tagged.code})`
      break
    case "SocketReadError":
      text = describeCause(tagged.cause) === "ping timeout" ? "Gateway stopped responding" : "Connection lost"
      break
    case "SocketWriteError":
      text = "Could not send to gateway"
      break
    case "GatewayUnavailable":
      text = "Gateway unavailable"
      break
    default:
      text = describeCause(reason) ?? describeCause(error) ?? "Unknown error"
  }
  return redactTokens(text)
}

const ENVIRONMENTS: ReadonlyArray<Environment> = ["personal", "work"]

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
  /** The current status, then each change. */
  readonly status: Stream.Stream<GatewayStatus>
  readonly currentStatus: Effect.Effect<GatewayStatus>
  readonly listAgents: Effect.Effect<ReadonlyArray<Agent>>
  readonly events: Stream.Stream<GatewayEvent>
  /** Connected flags on each status change (no initial value). */
  readonly connections: Stream.Stream<GatewayConnectionStatus>
  readonly openMic: (params: {
    readonly sessionId: SessionId
    readonly focusAgentId: AgentId | null
    readonly handsFree: boolean
  }) => Stream.Stream<SttResult>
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
}>()("swa/GatewayClient") {
  static readonly makeFake = (): Effect.Effect<GatewayFakeHandle> =>
    Effect.gen(function*() {
      const eventPubSub = yield* PubSub.unbounded<GatewayEvent>()
      const connPubSub = yield* PubSub.sliding<GatewayConnectionStatus>(8)
      const statusRef = yield* SubscriptionRef.make<GatewayStatus>(UNCONFIGURED_STATUS)
      const callsRef = yield* Ref.make<ReadonlyArray<GatewayCall>>([])
      const configsRef = yield* Ref.make<ReadonlyArray<GatewayConfig>>([])
      const record = (call: GatewayCall) => Ref.update(callsRef, (list) => [...list, call])

      const setStatus = (status: GatewayStatus) =>
        SubscriptionRef.set(statusRef, status).pipe(
          Effect.andThen(PubSub.publish(connPubSub, toConnectionStatus(status))),
          Effect.asVoid
        )

      const service: GatewayShape = {
        configure: (config) =>
          Ref.update(configsRef, (list) => [...list, config]).pipe(
            Effect.andThen(setStatus({
              personal: config.personalUrl ? { _tag: "Connecting", attempt: 0 } : NOT_SET,
              work: config.workUrl ? { _tag: "Connecting", attempt: 0 } : NOT_SET
            }))
          ),
        status: SubscriptionRef.changes(statusRef),
        currentStatus: SubscriptionRef.get(statusRef),
        listAgents: Effect.succeed([]),
        events: Stream.fromPubSub(eventPubSub),
        connections: Stream.fromPubSub(connPubSub),
        openMic: ({ focusAgentId, handsFree, sessionId }) =>
          Stream.unwrap(
            record({ _tag: "OpenMic", sessionId, focusAgentId, handsFree }).pipe(
              Effect.as(Stream.empty)
            )
          ),
        pushAudio: ({ chunk, sessionId }) => record({ _tag: "PushAudio", sessionId, seq: chunk.seq }),
        closeMic: ({ sessionId }) => record({ _tag: "CloseMic", sessionId }),
        sendSpokenText: ({ focusAgentId, text }) => record({ _tag: "SendSpokenText", text, focusAgentId }),
        requestMore: (agentId) => record({ _tag: "RequestMore", agentId }),
        hearWaiting: (agentId) => record({ _tag: "HearWaiting", agentId }),
        interrupt: ({ agentId, interruptThread }) => record({ _tag: "Interrupt", agentId, interruptThread })
      }

      return {
        layer: Layer.succeed(GatewayClient, service),
        emitEvent: (event) => PubSub.publish(eventPubSub, event).pipe(Effect.asVoid),
        setConnected: (status) =>
          setStatus({
            personal: status.personalConnected ? { _tag: "Connected" } : { _tag: "Failed", reason: "Disconnected", attempt: 1 },
            work: status.workConnected ? { _tag: "Connected" } : { _tag: "Failed", reason: "Disconnected", attempt: 1 }
          }),
        setStatus,
        calls: Ref.get(callsRef),
        clearCalls: Ref.set(callsRef, []),
        configs: Ref.get(configsRef)
      }
    })

  static readonly layerFake: Layer.Layer<GatewayClient> = Layer.unwrap(
    Effect.map(GatewayClient.makeFake(), (handle) => handle.layer)
  )

  static readonly makeLive = (
    options: GatewayLiveOptions = {}
  ): Effect.Effect<GatewayShape, never, Scope.Scope> =>
    Effect.gen(function*() {
      const clientId = options.clientId ?? `swa-native-${Date.now()}`
      const retryBaseMs = Duration.toMillis(Duration.fromInputUnsafe(options.retryBase ?? "1 second"))
      const retryMaxMs = Duration.toMillis(Duration.fromInputUnsafe(options.retryMax ?? "15 seconds"))
      const webSocketConstructor = options.webSocketConstructor ?? Socket.layerWebSocketConstructorGlobal

      const agentEnvMap = yield* Ref.make<ReadonlyMap<AgentId, Environment>>(new Map())
      const statusRef = yield* SubscriptionRef.make<GatewayStatus>(UNCONFIGURED_STATUS)
      const connPubSub = yield* PubSub.sliding<GatewayConnectionStatus>(8)
      const eventPubSub = yield* PubSub.unbounded<GatewayEvent>()
      const entriesRef = yield* Ref.make<ReadonlyArray<EnvClientEntry>>([])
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
            retryPolicy: Schedule.min([
              Schedule.exponential(Duration.millis(retryBaseMs), 2),
              Schedule.spaced(Duration.millis(retryMaxMs))
            ]),
            onTransientError: (error) => markFailed(generation, environment, describeGatewayError(error))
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
          const subscribeLoop = Effect.gen(function*() {
            let delayMs = retryBaseMs
            while (true) {
              let received = false
              const exit = yield* client.SubscribeEvents({ clientId: `${clientId}-${environment}` }).pipe(
                Stream.tap((event) => {
                  received = true
                  return indexEvent(event)
                }),
                Stream.runForEach((event) => PubSub.publish(eventPubSub, event)),
                Effect.exit
              )
              if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
                const reason = describeGatewayError(Cause.squash(exit.cause))
                yield* updateEnv(generation, environment, (s) =>
                  s._tag === "Connected" ? s : { _tag: "Failed", reason, attempt: attemptOf(s) + 1 })
              }
              if (received) delayMs = retryBaseMs
              yield* Effect.sleep(Duration.millis(delayMs))
              delayMs = Math.min(delayMs * 2, retryMaxMs)
            }
          })
          yield* Effect.forkIn(subscribeLoop, scope)
          return { environment, client } satisfies EnvClientEntry
        })

      const configure = (config: GatewayConfig): Effect.Effect<void> =>
        configureLock.withPermits(1)(
          Effect.gen(function*() {
            const generation = yield* Ref.updateAndGet(generationRef, (n) => n + 1)
            const previous = yield* Ref.getAndSet(currentScopeRef, null)
            yield* Ref.set(entriesRef, [])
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

      const onEach = (f: (entry: EnvClientEntry) => Effect.Effect<unknown, unknown>) =>
        connectedEntries.pipe(
          Effect.flatMap((entries) =>
            Effect.forEach(entries, (entry) => Effect.ignore(f(entry)), { concurrency: "unbounded", discard: true })
          )
        )

      const onOne = (
        agentId: AgentId | null,
        f: (entry: EnvClientEntry) => Effect.Effect<unknown, unknown>
      ) =>
        resolveEntry(agentId).pipe(
          Effect.flatMap((entry) => (entry === undefined ? Effect.void : Effect.ignore(f(entry))))
        )

      const service: GatewayShape = {
        configure,
        status: SubscriptionRef.changes(statusRef),
        currentStatus: SubscriptionRef.get(statusRef),
        listAgents: connectedEntries.pipe(
          Effect.flatMap((entries) =>
            Effect.forEach(
              entries,
              (entry) =>
                entry.client.ListAgents(void 0).pipe(
                  Effect.tap(indexAgents),
                  Effect.catch(() => Effect.succeed([] as ReadonlyArray<Agent>))
                ),
              { concurrency: "unbounded" }
            )
          ),
          Effect.map((lists) => lists.flat())
        ),
        events: Stream.fromPubSub(eventPubSub),
        connections: Stream.fromPubSub(connPubSub),
        openMic: ({ focusAgentId, handsFree, sessionId }) =>
          Stream.unwrap(
            resolveEntry(focusAgentId).pipe(
              Effect.map((entry) =>
                entry === undefined
                  ? Stream.empty
                  : entry.client
                    .OpenMic({ sessionId, focusAgentId, handsFree })
                    .pipe(Stream.catch(() => Stream.empty))
              )
            )
          ),
        pushAudio: ({ chunk, sessionId }) => onEach((entry) => entry.client.PushAudio({ sessionId, chunk })),
        closeMic: ({ sessionId }) => onEach((entry) => entry.client.CloseMic({ sessionId })),
        sendSpokenText: ({ focusAgentId, text }) =>
          onOne(focusAgentId, (entry) => entry.client.SendSpokenText({ text, focusAgentId })),
        requestMore: (agentId) => onOne(agentId, (entry) => entry.client.RequestMore({ agentId })),
        hearWaiting: (agentId) => onOne(agentId, (entry) => entry.client.HearWaiting({ agentId })),
        interrupt: ({ agentId, interruptThread }) =>
          onEach((entry) => entry.client.Interrupt({ agentId, interruptThread }))
      }

      return service
    })

  /** The runtime-switchable live client. It starts with no gateway until `configure` runs. */
  static readonly layerLive = (options: GatewayLiveOptions = {}): Layer.Layer<GatewayClient> =>
    Layer.effect(GatewayClient, GatewayClient.makeLive(options))
}
