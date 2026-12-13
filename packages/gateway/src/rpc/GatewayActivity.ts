import type { GatewayEvent, SttResult } from "@swa/protocol"
import { Context, Effect, Layer, Ref } from "effect"

/** What one app (one `clientId`) has done on this gateway since it started. */
export interface ClientActivity {
  /** Open `SubscribeEvents` streams right now. */
  readonly subscriptions: number
  /** `SubscribeEvents` streams opened in total (reconnects included). */
  readonly subscribed: number
  readonly snapshots: number
  /** `UtteranceStarted` events delivered to this client. */
  readonly utterances: number
  /** Of those, the ones nobody asked for (an agent speaking up, a catch-up). */
  readonly announcements: number
  /** Bytes of `UtteranceAudio` (TTS PCM) delivered to this client. */
  readonly audioBytes: number
  readonly micSessions: number
}

/**
 * Counters for `/status`: which RPCs ran, what the microphone sessions carried and what each
 * connected app was sent. Counts and sizes only, never words or audio, so `/status` stays safe
 * to paste into a bug report. The CI end-to-end test reads them to check, from the gateway's
 * side, that the real app connected, listed its agents, streamed a voice turn and received the
 * spoken reply.
 */
export interface ActivitySnapshot {
  readonly startedAtMs: number
  readonly rpcs: Readonly<Record<string, number>>
  readonly mic: {
    readonly opened: number
    readonly closed: number
    readonly chunks: number
    readonly bytes: number
    /** Sessions whose words were answered. */
    readonly transcribed: number
    /** Sessions that transcribed to nothing. */
    readonly empty: number
    /** Sessions with words that were left alone (not addressed, an echo, a duplicate...). */
    readonly ignored: number
  }
  readonly clients: Readonly<Record<string, ClientActivity>>
}

const EMPTY_CLIENT: ClientActivity = {
  subscriptions: 0,
  subscribed: 0,
  snapshots: 0,
  utterances: 0,
  announcements: 0,
  audioBytes: 0,
  micSessions: 0
}

/** At most this many client ids are kept; the oldest idle ones go first. */
const MAX_CLIENTS = 32

export class GatewayActivity extends Context.Service<GatewayActivity, {
  readonly rpc: (name: string) => Effect.Effect<void>
  readonly subscribed: (clientId: string) => Effect.Effect<void>
  readonly unsubscribed: (clientId: string) => Effect.Effect<void>
  readonly delivered: (clientId: string, event: GatewayEvent) => Effect.Effect<void>
  readonly micOpened: (clientId: string | undefined) => Effect.Effect<void>
  readonly micAudio: (bytes: number) => Effect.Effect<void>
  readonly micClosed: Effect.Effect<void>
  readonly micResult: (result: SttResult) => Effect.Effect<void>
  readonly snapshot: Effect.Effect<ActivitySnapshot>
}>()("swa/GatewayActivity") {
  static readonly make = Effect.gen(function*() {
    const startedAtMs = Date.now()
    const state = yield* Ref.make<ActivitySnapshot>({
      startedAtMs,
      rpcs: {},
      mic: { opened: 0, closed: 0, chunks: 0, bytes: 0, transcribed: 0, empty: 0, ignored: 0 },
      clients: {}
    })

    const updateClient = (clientId: string, f: (c: ClientActivity) => ClientActivity) =>
      Ref.update(state, (s) => {
        const clients: Record<string, ClientActivity> = { ...s.clients, [clientId]: f(s.clients[clientId] ?? EMPTY_CLIENT) }
        const ids = Object.keys(clients)
        for (const id of ids) {
          if (Object.keys(clients).length <= MAX_CLIENTS) break
          if (id !== clientId && clients[id]!.subscriptions === 0) delete clients[id]
        }
        return { ...s, clients }
      })
    const updateMic = (f: (m: ActivitySnapshot["mic"]) => ActivitySnapshot["mic"]) =>
      Ref.update(state, (s) => ({ ...s, mic: f(s.mic) }))

    return GatewayActivity.of({
      rpc: (name) => Ref.update(state, (s) => ({ ...s, rpcs: { ...s.rpcs, [name]: (s.rpcs[name] ?? 0) + 1 } })),
      subscribed: (clientId) =>
        updateClient(clientId, (c) => ({ ...c, subscriptions: c.subscriptions + 1, subscribed: c.subscribed + 1 })),
      unsubscribed: (clientId) =>
        updateClient(clientId, (c) => ({ ...c, subscriptions: Math.max(0, c.subscriptions - 1) })),
      delivered: (clientId, event) => {
        switch (event._tag) {
          case "AgentsSnapshot":
            return updateClient(clientId, (c) => ({ ...c, snapshots: c.snapshots + 1 }))
          case "UtteranceStarted":
            return updateClient(clientId, (c) => ({
              ...c,
              utterances: c.utterances + 1,
              announcements: c.announcements + (event.unprompted === true ? 1 : 0)
            }))
          case "UtteranceAudio":
            return updateClient(clientId, (c) => ({ ...c, audioBytes: c.audioBytes + event.chunk.pcm16.byteLength }))
          default:
            return Effect.void
        }
      },
      micOpened: (clientId) =>
        updateMic((m) => ({ ...m, opened: m.opened + 1 })).pipe(
          Effect.andThen(clientId === undefined ? Effect.void : updateClient(clientId, (c) => ({ ...c, micSessions: c.micSessions + 1 })))
        ),
      micAudio: (bytes) => updateMic((m) => ({ ...m, chunks: m.chunks + 1, bytes: m.bytes + bytes })),
      micClosed: updateMic((m) => ({ ...m, closed: m.closed + 1 })),
      micResult: (result) =>
        result.partial
          ? Effect.void
          : updateMic((m) =>
            result.text.trim().length > 0
              ? { ...m, transcribed: m.transcribed + 1 }
              : result.ignoredReason !== undefined
              ? { ...m, ignored: m.ignored + 1 }
              : { ...m, empty: m.empty + 1 }
          ),
      snapshot: Ref.get(state)
    })
  })

  static readonly layer: Layer.Layer<GatewayActivity> = Layer.effect(GatewayActivity, GatewayActivity.make)
}
