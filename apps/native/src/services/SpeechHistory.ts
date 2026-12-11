import {
  ALL_AGENT_PERSONAS,
  type Environment,
  Events,
  HOST_PERSONA,
  TranscriptItem
} from "@swa/protocol"
import { Context, Data, Duration, Effect, Layer, PubSub, Queue, Schedule, Stream, SubscriptionRef } from "effect"
import { EventJournal, EventLog, EventLogEncryption, EventLogRemote } from "effect/eventlog"
import { RpcClient, RpcSerialization } from "effect/rpc"
import { Socket } from "effect/socket"
import { HISTORY_ID_PREFIX } from "../machine/Transcript.ts"
import { redactTokens } from "../settings/gatewayUrl.ts"
import { Nocturne } from "../theme/Nocturne.ts"
import { GatewayClient, type GatewayConfig, type GatewayStatus } from "./GatewayClient.ts"

/** One spoken line from a gateway's history (`/eventlog` or `ListSpeechHistory`). Receipts are not transcript lines. */
export type SpeechLogEntry =
  | { readonly _tag: "UserSaid"; readonly payload: Events.UserSaidPayload }
  | { readonly _tag: "HostReplied"; readonly payload: Events.HostRepliedPayload }
  | { readonly _tag: "AgentSpoke"; readonly payload: Events.AgentSpokePayload }

/**
 * Why a gateway's history could not be read. `Unsupported` means it can never
 * work for this engine or gateway (no WebCrypto for the event-log client, or a
 * gateway older than `ListSpeechHistory`), so it is not retried.
 */
export class SpeechHistoryError extends Data.TaggedError("SpeechHistoryError")<{
  readonly reason: "Unsupported" | "Failed"
  readonly message: string
}> {}

/** `wss://host/rpc?token=x` -> `wss://host/eventlog?token=x`: same host, same token. */
export const eventLogUrl = (rpcUrl: string): string => {
  const q = rpcUrl.indexOf("?")
  const base = q === -1 ? rpcUrl : rpcUrl.slice(0, q)
  const query = q === -1 ? "" : rpcUrl.slice(q)
  const path = /\/rpc\/?$/.test(base) ? base.replace(/\/rpc\/?$/, "/eventlog") : `${base.replace(/\/$/, "")}/eventlog`
  return `${path}${query}`
}

const agentColor = (name: string) => ALL_AGENT_PERSONAS.find((p) => p.name === name)?.colorHex

/** A logged line as a transcript line. Its id is `log:` + the logged id (the live `utteranceId` for spoken lines). */
export const toTranscriptItem = (entry: SpeechLogEntry): TranscriptItem => {
  switch (entry._tag) {
    case "UserSaid":
      return new TranscriptItem({
        id: `${HISTORY_ID_PREFIX}${entry.payload.id}`,
        speaker: "you",
        agentId: entry.payload.targetAgentId,
        agentName: "You",
        threadTitle: "",
        environment: entry.payload.environment,
        colorHex: Nocturne.colors.you,
        text: entry.payload.text,
        canExpandMore: false,
        attachments: [],
        timestampMs: entry.payload.at
      })
    case "HostReplied":
      return new TranscriptItem({
        id: `${HISTORY_ID_PREFIX}${entry.payload.id}`,
        speaker: "host",
        agentId: null,
        agentName: HOST_PERSONA.name,
        threadTitle: "",
        environment: entry.payload.environment,
        colorHex: HOST_PERSONA.colorHex,
        text: entry.payload.text,
        canExpandMore: entry.payload.canExpandMore ?? false,
        attachments: entry.payload.attachments ?? [],
        timestampMs: entry.payload.at
      })
    case "AgentSpoke":
      return new TranscriptItem({
        id: `${HISTORY_ID_PREFIX}${entry.payload.id}`,
        speaker: "agent",
        agentId: entry.payload.agentId,
        agentName: entry.payload.agentName,
        threadTitle: entry.payload.threadTitle ?? "",
        environment: entry.payload.environment,
        colorHex: entry.payload.colorHex ?? agentColor(entry.payload.agentName) ?? HOST_PERSONA.colorHex,
        text: entry.payload.text,
        canExpandMore: entry.payload.canExpandMore,
        attachments: entry.payload.attachments ?? [],
        timestampMs: entry.payload.at
      })
  }
}

/**
 * Whether the stock event-log client can run here. It signs in with an
 * Ed25519 key through WebCrypto, which Hermes (React Native 0.83) does not have.
 */
export const hasWebCrypto = (): boolean => {
  const c: unknown = Reflect.get(globalThis, "crypto")
  return typeof c === "object" && c !== null && typeof Reflect.get(c, "subtle") === "object"
}

/** Where one gateway's history comes from. */
export interface HistoryTarget {
  readonly environment: Environment
  /** The gateway's `/rpc` URL (with its token). */
  readonly url: string
}

/** Which history source this engine can use. */
export type HistorySourceKind = "eventlog" | "rpc"

/** `/eventlog` needs WebCrypto to sign in; without it (Hermes today) history comes from `ListSpeechHistory`. */
export const chooseHistorySource = (webCrypto: boolean): HistorySourceKind => (webCrypto ? "eventlog" : "rpc")

const OLD_GATEWAY = /Unknown request tag/i

/**
 * Reads one gateway's speech history. The stream stays open while the
 * gateway is connected: the event-log source appends lines as the gateway
 * writes them; the RPC source lists once (live lines arrive on
 * `SubscribeEvents` anyway).
 */
export class SpeechLogSource extends Context.Service<SpeechLogSource, {
  readonly kind: HistorySourceKind
  readonly open: (target: HistoryTarget) => Stream.Stream<SpeechLogEntry, SpeechHistoryError>
}>()("swa/SpeechLogSource") {
  /**
   * The `effect/eventlog` client: an in-memory journal, a fresh identity per
   * connection and the unencrypted remote over the gateway's `/eventlog`
   * WebSocket (schema-binary frames, store `"default"`).
   */
  static readonly layerRemote = (options: {
    readonly webSocketConstructor?: Layer.Layer<Socket.WebSocketConstructor> | undefined
    /** For tests: pretend WebCrypto is missing. */
    readonly webCrypto?: (() => boolean) | undefined
  } = {}): Layer.Layer<SpeechLogSource> =>
    Layer.succeed(SpeechLogSource, {
      kind: "eventlog",
      open: ({ url }) =>
        Stream.unwrap(
          Effect.gen(function*() {
            if (!(options.webCrypto ?? hasWebCrypto)()) {
              return yield* new SpeechHistoryError({
                reason: "Unsupported",
                message: "this JavaScript engine has no WebCrypto (crypto.subtle), which the event-log client needs to sign in"
              })
            }
            const queue = yield* Queue.unbounded<SpeechLogEntry>()
            const offer = (entry: SpeechLogEntry) => Queue.offer(queue, entry).pipe(Effect.asVoid)
            const handlers = EventLog.group(Events.SpeechEvents, (h) =>
              h
                .handle("UserSaid", ({ payload }) => offer({ _tag: "UserSaid", payload }))
                .handle("HostReplied", ({ payload }) => offer({ _tag: "HostReplied", payload }))
                .handle("AgentSpoke", ({ payload }) => offer({ _tag: "AgentSpoke", payload }))
                .handle("ActionExecuted", () => Effect.void))
            const protocol = RpcClient.layerProtocolSocket({
              pingInterval: "10 seconds",
              pingTimeout: "15 seconds"
            }).pipe(
              Layer.provide(Socket.layerWebSocket(eventLogUrl(url), { openTimeout: "10 seconds" })),
              Layer.provide(options.webSocketConstructor ?? Socket.layerWebSocketConstructorGlobal),
              // The gateway serves `/eventlog` with schema-binary frames (its entries are bytes).
              Layer.provide(RpcSerialization.layerSchemaBinary())
            )
            const identity = Layer.effect(EventLog.Identity, EventLog.makeIdentity).pipe(
              Layer.provide(EventLogEncryption.layerSubtle)
            )
            const client = EventLogRemote.layerUnencrypted.pipe(
              Layer.provide(protocol),
              Layer.provideMerge(EventLog.layer(Events.SpeechLog, handlers)),
              Layer.provide(EventJournal.layerMemory),
              Layer.provide(identity)
            )
            yield* Layer.build(client).pipe(
              Effect.mapError((cause) =>
                new SpeechHistoryError({ reason: "Failed", message: redactTokens(String(cause)) })
              )
            )
            return Stream.fromQueue(queue)
          })
        )
    })

  /**
   * `ListSpeechHistory` on the gateway's own `/rpc` connection: one list per
   * (re)connect. A gateway older than that RPC gives no history, quietly.
   */
  static readonly layerRpc = (options: { readonly limit?: number | undefined } = {}): Layer.Layer<
    SpeechLogSource,
    never,
    GatewayClient
  > =>
    Layer.effect(
      SpeechLogSource,
      Effect.gen(function*() {
        const gateway = yield* GatewayClient
        return {
          kind: "rpc" as const,
          open: ({ environment }) =>
            gateway.listSpeechHistory(environment, options.limit ?? 200).pipe(
              Effect.mapError((error) =>
                OLD_GATEWAY.test(error.reason)
                  ? new SpeechHistoryError({
                    reason: "Unsupported",
                    message: "this gateway is older than ListSpeechHistory, so there is no history"
                  })
                  : new SpeechHistoryError({ reason: "Failed", message: error.reason })
              ),
              Effect.map((entries): ReadonlyArray<SpeechLogEntry> => entries),
              Stream.fromEffect,
              Stream.flatMap((entries) => Stream.fromIterable(entries)),
              // Done until the next reconnect, which opens it again.
              Stream.concat(Stream.never)
            )
        }
      })
    )

  /**
   * The event-log client where this engine has WebCrypto, `ListSpeechHistory`
   * otherwise (Hermes on device today).
   */
  static readonly layerAuto = (options: {
    readonly webCrypto?: (() => boolean) | undefined
    readonly webSocketConstructor?: Layer.Layer<Socket.WebSocketConstructor> | undefined
    readonly limit?: number | undefined
  } = {}): Layer.Layer<SpeechLogSource, never, GatewayClient> =>
    Layer.unwrap(
      Effect.gen(function*() {
        const kind = chooseHistorySource((options.webCrypto ?? hasWebCrypto)())
        yield* Effect.logInfo(
          kind === "eventlog"
            ? "[history] reading /eventlog (WebCrypto available)"
            : "[history] no WebCrypto here: loading history with ListSpeechHistory"
        )
        return kind === "eventlog"
          ? SpeechLogSource.layerRemote({ webSocketConstructor: options.webSocketConstructor })
          : SpeechLogSource.layerRpc({ limit: options.limit })
      })
    )
}

/** How one gateway's history is doing, for logs and tests. */
export type HistoryState =
  | { readonly _tag: "Off" }
  | { readonly _tag: "Reading" }
  | { readonly _tag: "Unavailable"; readonly reason: string }
  | { readonly _tag: "Retrying"; readonly reason: string }

const OFF: HistoryState = { _tag: "Off" }

const ENVIRONMENTS: ReadonlyArray<Environment> = ["personal", "work"]

/** The URL an environment's history should read now: only while its RPC connection is up. */
const targetUrl = (environment: Environment, config: GatewayConfig, status: GatewayStatus): string | null => {
  const url = environment === "personal" ? config.personalUrl : config.workUrl
  return url && status[environment]._tag === "Connected" ? url : null
}

/**
 * The transcript history of every connected gateway. One reader per gateway,
 * started on connect, restarted on every reconnect and stopped on
 * disconnect. A reader that fails is logged and retried with backoff; one
 * that can't work here (no WebCrypto, an older gateway) logs once and stops.
 * It never affects the voice path or the other gateway.
 */
export class SpeechHistory extends Context.Service<SpeechHistory, {
  /** Batches of logged lines (history first, then live), already mapped to transcript lines. */
  readonly items: Stream.Stream<ReadonlyArray<TranscriptItem>>
  readonly states: Effect.Effect<Readonly<Record<Environment, HistoryState>>>
}>()("swa/SpeechHistory") {
  static readonly make = (options: {
    readonly retryBase?: Duration.Input | undefined
    readonly retryMax?: Duration.Input | undefined
  } = {}) =>
    Effect.gen(function*() {
      const gateway = yield* GatewayClient
      const source = yield* SpeechLogSource
      const retryBase = options.retryBase ?? "2 seconds"
      const retryMax = options.retryMax ?? "60 seconds"
      const pubsub = yield* PubSub.unbounded<ReadonlyArray<TranscriptItem>>({ replay: 64 })
      const statesRef = yield* SubscriptionRef.make<Readonly<Record<Environment, HistoryState>>>({
        personal: OFF,
        work: OFF
      })
      const setState = (environment: Environment, state: HistoryState) =>
        SubscriptionRef.update(statesRef, (s) => ({ ...s, [environment]: state }))

      const readOnce = (target: HistoryTarget) =>
        source.open(target).pipe(
          Stream.chunks,
          Stream.runForEach((batch) => PubSub.publish(pubsub, batch.map(toTranscriptItem))),
          Effect.tapError((error) =>
            Effect.logWarning(`[history] ${target.environment}: ${error.message}`).pipe(
              Effect.andThen(setState(
                target.environment,
                error.reason === "Unsupported"
                  ? { _tag: "Unavailable", reason: error.message }
                  : { _tag: "Retrying", reason: error.message }
              ))
            )
          )
        )

      const follow = (environment: Environment, url: string | null): Effect.Effect<void> =>
        url === null
          ? setState(environment, OFF)
          : setState(environment, { _tag: "Reading" }).pipe(
            Effect.andThen(readOnce({ environment, url })),
            // The event log closed cleanly: read again after a pause (lines already shown are skipped).
            Effect.andThen(Effect.sleep(retryBase)),
            Effect.retry({
              while: (error) => error.reason !== "Unsupported",
              schedule: Schedule.min([Schedule.exponential(retryBase, 2), Schedule.spaced(retryMax)])
            }),
            Effect.forever,
            // Only `Unsupported` gets here: stop quietly, the voice path is unaffected.
            Effect.catch(() => Effect.void)
          )

      // Each gateway on its own, so one reconnecting doesn't reread the other.
      for (const environment of ENVIRONMENTS) {
        yield* Stream.zipLatest(gateway.config, gateway.status).pipe(
          Stream.map(([config, status]) => targetUrl(environment, config, status)),
          Stream.changes,
          Stream.switchMap((url) => Stream.fromEffect(follow(environment, url))),
          Stream.runDrain,
          Effect.forkScoped
        )
      }

      return {
        items: Stream.fromPubSub(pubsub),
        states: SubscriptionRef.get(statesRef)
      }
    })

  static readonly layer = (options?: Parameters<typeof SpeechHistory.make>[0]) =>
    Layer.effect(SpeechHistory, SpeechHistory.make(options))

  /** For tests and demo mode: no history. */
  static readonly layerEmpty = Layer.succeed(SpeechHistory, {
    items: Stream.empty,
    states: Effect.succeed({ personal: OFF, work: OFF })
  })
}
