import { GatewayRpcs, GatewayUnavailable } from "@swa/protocol"
import { Effect, Stream } from "effect"
import { SpeechHistory } from "../eventlog/SpeechHistory.ts"
import { Tts } from "../speech/Tts.ts"
import { GatewayActivity } from "./GatewayActivity.ts"
import { GatewayHub } from "./GatewayHub.ts"

/**
 * Thin RPC adapter over `GatewayHub`. The hub owns every side effect, including writing the
 * speech log, so utterances that come from T3 milestones are logged the same way as replies.
 * Each call is also counted in `GatewayActivity` (shown on `/status`).
 */
export const RpcHandlersLive = GatewayRpcs.toLayer(
  Effect.gen(function*() {
    const hub = yield* GatewayHub
    const tts = yield* Tts
    const history = yield* SpeechHistory
    const activity = yield* GatewayActivity
    const count = (name: string) => activity.rpc(name)
    const counted = <A, E, R>(name: string, effect: Effect.Effect<A, E, R>) => Effect.andThen(count(name), effect)

    return GatewayRpcs.of({
      ListAgents: () =>
        counted("ListAgents", hub.snapshotAgents()).pipe(
          Effect.mapError((e) => new GatewayUnavailable({ reason: e.reason }))
        ),

      SubscribeEvents: ({ clientId }) =>
        Stream.unwrap(
          Effect.acquireRelease(
            count("SubscribeEvents").pipe(Effect.andThen(activity.subscribed(clientId))),
            () => activity.unsubscribed(clientId)
          ).pipe(
            Effect.as(hub.subscribe(clientId).pipe(Stream.tap((event) => activity.delivered(clientId, event))))
          )
        ),

      OpenMic: ({ attention, clientId, focusAgentId, handsFree, peers, primary, sessionId }) =>
        Stream.unwrap(
          count("OpenMic").pipe(
            Effect.andThen(activity.micOpened(clientId)),
            Effect.andThen(hub.openMic({ sessionId, focusAgentId, handsFree, clientId, attention, primary, peers }))
          )
        ).pipe(Stream.tap(activity.micResult)),

      PushAudio: ({ chunk, sessionId }) =>
        counted("PushAudio", activity.micAudio(chunk.pcm16.byteLength)).pipe(
          Effect.andThen(hub.pushAudio(sessionId, chunk))
        ),

      CloseMic: ({ sessionId }) => counted("CloseMic", activity.micClosed).pipe(Effect.andThen(hub.closeMic(sessionId))),

      SendSpokenText: ({ focusAgentId, text }) =>
        counted("SendSpokenText", hub.handleSpokenText({ text, focusAgentId, source: "typed" })),

      RequestMore: ({ agentId }) =>
        counted("RequestMore", hub.requestMore(agentId)).pipe(Effect.map((accepted) => ({ accepted }))),

      HearWaiting: ({ agentId }) =>
        counted("HearWaiting", hub.hearWaiting(agentId)).pipe(Effect.map((accepted) => ({ accepted }))),

      Interrupt: ({ agentId, interruptThread }) => counted("Interrupt", hub.interruptActive({ agentId, interruptThread })),

      RespondPending: (request) => counted("RespondPending", hub.respondPending(request)),

      Speak: ({ lang, text, voice }) => Stream.unwrap(count("Speak").pipe(Effect.as(tts.synthesize({ voice, lang, text })))),

      SetHandsFree: ({ clientId, enabled }) =>
        counted("SetHandsFree", hub.setHandsFree(clientId, enabled)).pipe(Effect.map((handsFree) => ({ handsFree }))),

      SetPresence: ({ clientId, presence }) =>
        counted("SetPresence", hub.setPresence(clientId, presence)).pipe(Effect.map((effective) => ({ presence: effective }))),

      ListSpeechHistory: ({ limit }) => counted("ListSpeechHistory", history.recent(limit))
    })
  })
)
