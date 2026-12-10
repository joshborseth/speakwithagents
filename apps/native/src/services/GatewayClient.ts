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
import { Context, Effect, Layer, PubSub, Ref, Stream } from "effect"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"

export interface GatewayConfig {
  readonly personalUrl?: string | null | undefined
  readonly workUrl?: string | null | undefined
  readonly clientId?: string | undefined
}

export interface GatewayConnectionStatus {
  readonly personalConnected: boolean
  readonly workConnected: boolean
}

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
  readonly setConnected: (status: GatewayConnectionStatus) => Effect.Effect<void>
  readonly calls: Effect.Effect<ReadonlyArray<GatewayCall>>
  readonly clearCalls: Effect.Effect<void>
}

interface EnvClientEntry {
  readonly environment: Environment
  readonly client: RpcClient.FromGroup<typeof GatewayRpcs, unknown>
}

/**
 * Dual-environment (Personal + Work) Effect RPC WebSocket gateway client.
 * Connects to zero, one, or both gateway URLs simultaneously, merges their
 * event streams, and routes agent-targeted RPC calls to the owning environment.
 */
export class GatewayClient extends Context.Service<GatewayClient, {
  readonly listAgents: Effect.Effect<ReadonlyArray<Agent>>
  readonly events: Stream.Stream<GatewayEvent>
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
      const callsRef = yield* Ref.make<ReadonlyArray<GatewayCall>>([])
      const record = (call: GatewayCall) => Ref.update(callsRef, (list) => [...list, call])

      const service: Context.Service.Shape<typeof GatewayClient> = {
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
        setConnected: (status) => PubSub.publish(connPubSub, status).pipe(Effect.asVoid),
        calls: Ref.get(callsRef),
        clearCalls: Ref.set(callsRef, [])
      }
    })

  static readonly layerFake: Layer.Layer<GatewayClient> = Layer.unwrap(
    Effect.map(GatewayClient.makeFake(), (handle) => handle.layer)
  )

  static readonly layerLive = (config: GatewayConfig): Layer.Layer<GatewayClient> =>
    Layer.effect(
      GatewayClient,
      Effect.gen(function*() {
        const clientId = config.clientId ?? `swa-native-${Date.now()}`
        const agentEnvMap = yield* Ref.make<ReadonlyMap<AgentId, Environment>>(new Map())
        const connStateRef = yield* Ref.make<GatewayConnectionStatus>({
          personalConnected: false,
          workConnected: false
        })
        const connPubSub = yield* PubSub.sliding<GatewayConnectionStatus>(8)

        const updateConnected = (env: Environment, connected: boolean) =>
          Ref.updateAndGet(connStateRef, (s) =>
            env === "personal"
              ? { ...s, personalConnected: connected }
              : { ...s, workConnected: connected }
          ).pipe(
            Effect.flatMap((next) => PubSub.publish(connPubSub, next)),
            Effect.asVoid
          )

        const buildEnvClient = (environment: Environment, url: string) =>
          Effect.gen(function*() {
            const protocolLayer = RpcClient.layerProtocolSocket({
              pingInterval: "10 seconds",
              pingTimeout: "15 seconds",
              retryTransientErrors: true
            }).pipe(
              Layer.provide(Socket.layerWebSocket(url)),
              Layer.provide(Socket.layerWebSocketConstructorGlobal),
              Layer.provide(RpcSerialization.layerNdjson)
            )
            const ctx = yield* Layer.build(protocolLayer)
            const client = yield* RpcClient.make(GatewayRpcs).pipe(Effect.provide(ctx))
            yield* updateConnected(environment, true)
            return { environment, client } satisfies EnvClientEntry
          })

        const entries: Array<EnvClientEntry> = []
        if (config.personalUrl) {
          entries.push(yield* buildEnvClient("personal", config.personalUrl))
        }
        if (config.workUrl) {
          entries.push(yield* buildEnvClient("work", config.workUrl))
        }

        const resolveEntry = (agentId: AgentId | null): Effect.Effect<EnvClientEntry | undefined> =>
          Effect.gen(function*() {
            if (entries.length === 0) return undefined
            if (agentId !== null) {
              const map = yield* Ref.get(agentEnvMap)
              const env = map.get(agentId)
              if (env !== undefined) {
                const match = entries.find((e) => e.environment === env)
                if (match !== undefined) return match
              }
            }
            return entries[0]
          })

        const indexEvent = (event: GatewayEvent): Effect.Effect<void> => {
          if (event._tag === "AgentsSnapshot") {
            return Ref.update(agentEnvMap, (prev) => {
              const next = new Map(prev)
              for (const agent of event.agents) {
                next.set(agent.id, agent.environment)
              }
              return next
            })
          }
          if (event._tag === "AgentUpdated" || event._tag === "AgentWaiting") {
            return Ref.update(agentEnvMap, (prev) => {
              const next = new Map(prev)
              next.set(event.agent.id, event.agent.environment)
              return next
            })
          }
          return Effect.void
        }

        const eventStreams = entries.map((entry) =>
          entry.client
            .SubscribeEvents({ clientId: `${clientId}-${entry.environment}` })
            .pipe(
              Stream.tap(indexEvent),
              Stream.catch(() =>
                Stream.unwrap(
                  updateConnected(entry.environment, false).pipe(Effect.as(Stream.empty))
                )
              )
            )
        )

        const mergedEvents: Stream.Stream<GatewayEvent> =
          eventStreams.length === 0
            ? Stream.empty
            : Stream.mergeAll(eventStreams, { concurrency: "unbounded" })

        const service: Context.Service.Shape<typeof GatewayClient> = {
          listAgents: Effect.forEach(
            entries,
            (entry) =>
              entry.client.ListAgents(void 0).pipe(
                Effect.tap((agents) =>
                  Ref.update(agentEnvMap, (prev) => {
                    const next = new Map(prev)
                    for (const agent of agents) {
                      next.set(agent.id, agent.environment)
                    }
                    return next
                  })
                ),
                Effect.catch(() => Effect.succeed([] as ReadonlyArray<Agent>))
              ),
            { concurrency: "unbounded" }
          ).pipe(Effect.map((lists) => lists.flat())),

          events: mergedEvents,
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

          pushAudio: ({ chunk, sessionId }) =>
            Effect.forEach(
              entries,
              (entry) => entry.client.PushAudio({ sessionId, chunk }).pipe(Effect.ignore),
              { concurrency: "unbounded", discard: true }
            ),

          closeMic: ({ sessionId }) =>
            Effect.forEach(
              entries,
              (entry) => entry.client.CloseMic({ sessionId }).pipe(Effect.ignore),
              { concurrency: "unbounded", discard: true }
            ),

          sendSpokenText: ({ focusAgentId, text }) =>
            resolveEntry(focusAgentId).pipe(
              Effect.flatMap((entry) =>
                entry === undefined
                  ? Effect.void
                  : entry.client.SendSpokenText({ text, focusAgentId }).pipe(Effect.ignore)
              )
            ),

          requestMore: (agentId) =>
            resolveEntry(agentId).pipe(
              Effect.flatMap((entry) =>
                entry === undefined
                  ? Effect.void
                  : entry.client.RequestMore({ agentId }).pipe(Effect.ignore)
              )
            ),

          hearWaiting: (agentId) =>
            resolveEntry(agentId).pipe(
              Effect.flatMap((entry) =>
                entry === undefined
                  ? Effect.void
                  : entry.client.HearWaiting({ agentId }).pipe(Effect.ignore)
              )
            ),

          interrupt: ({ agentId, interruptThread }) =>
            Effect.forEach(
              entries,
              (entry) => entry.client.Interrupt({ agentId, interruptThread }).pipe(Effect.ignore),
              { concurrency: "unbounded", discard: true }
            )
        }

        return service
      })
    )
}
