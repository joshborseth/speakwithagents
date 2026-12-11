import { GatewayRpcs, GatewayUnavailable } from "@swa/protocol"
import { Effect, Stream } from "effect"
import { SpeechHistory } from "../eventlog/SpeechHistory.ts"
import { Tts } from "../speech/Tts.ts"
import { GatewayHub } from "./GatewayHub.ts"

/**
 * Thin RPC adapter over `GatewayHub`. The hub owns every side effect, including writing the
 * speech log, so utterances that come from T3 milestones are logged the same way as replies.
 */
export const RpcHandlersLive = GatewayRpcs.toLayer(
  Effect.gen(function*() {
    const hub = yield* GatewayHub
    const tts = yield* Tts
    const history = yield* SpeechHistory

    return GatewayRpcs.of({
      ListAgents: () =>
        hub.snapshotAgents().pipe(Effect.mapError((e) => new GatewayUnavailable({ reason: e.reason }))),

      SubscribeEvents: ({ clientId }) => hub.subscribe(clientId),

      OpenMic: ({ clientId, focusAgentId, handsFree, sessionId }) =>
        Stream.unwrap(hub.openMic({ sessionId, focusAgentId, handsFree, clientId })),

      PushAudio: ({ chunk, sessionId }) => hub.pushAudio(sessionId, chunk),

      CloseMic: ({ sessionId }) => hub.closeMic(sessionId),

      SendSpokenText: ({ focusAgentId, text }) => hub.handleSpokenText({ text, focusAgentId, source: "typed" }),

      RequestMore: ({ agentId }) => hub.requestMore(agentId).pipe(Effect.map((accepted) => ({ accepted }))),

      HearWaiting: ({ agentId }) => hub.hearWaiting(agentId).pipe(Effect.map((accepted) => ({ accepted }))),

      Interrupt: ({ agentId, interruptThread }) => hub.interruptActive({ agentId, interruptThread }),

      RespondPending: (request) => hub.respondPending(request),

      Speak: ({ lang, text, voice }) => tts.synthesize({ voice, lang, text }),

      SetHandsFree: ({ clientId, enabled }) =>
        hub.setHandsFree(clientId, enabled).pipe(Effect.map((handsFree) => ({ handsFree }))),

      ListSpeechHistory: ({ limit }) => history.recent(limit)
    })
  })
)
