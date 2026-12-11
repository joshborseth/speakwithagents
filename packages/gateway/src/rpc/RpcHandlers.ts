import {
  ActionReceipt,
  AgentNotFound,
  GatewayRpcs,
  GatewayUnavailable
} from "@swa/protocol"
import { Effect, Stream } from "effect"
import { GatewayConfig } from "../config/GatewayConfig.ts"
import { storeId, writeSpeech } from "../eventlog/EventLogServerLayer.ts"
import { Tts } from "../speech/Tts.ts"
import { T3Client } from "../t3/T3Client.ts"
import { GatewayHub } from "./GatewayHub.ts"

export const RpcHandlersLive = GatewayRpcs.toLayer(
  Effect.gen(function*() {
    const config = yield* GatewayConfig
    const hub = yield* GatewayHub
    const t3 = yield* T3Client
    const tts = yield* Tts
    const write = yield* writeSpeech

    const recordUser = (text: string, targetAgentId: typeof ActionReceipt.Type.agentId) =>
      write({
        storeId,
        event: "UserSaid",
        payload: {
          id: crypto.randomUUID(),
          environment: config.environment,
          text,
          targetAgentId,
          at: Date.now()
        }
      }).pipe(Effect.ignore)

    const recordAction = (receipt: ActionReceipt) =>
      write({
        storeId,
        event: "ActionExecuted",
        payload: { receipt }
      }).pipe(Effect.ignore)

    return GatewayRpcs.of({
      ListAgents: () =>
        hub
          .listAgents()
          .pipe(Effect.mapError((e) => new GatewayUnavailable({ reason: e.reason }))),

      SubscribeEvents: () =>
        Stream.unwrap(
          Effect.gen(function*() {
            const initial = yield* hub
              .listAgents()
              .pipe(Effect.mapError((e) => new GatewayUnavailable({ reason: e.reason })))
            return Stream.concat(
              Stream.make({
                _tag: "AgentsSnapshot" as const,
                environment: config.environment,
                agents: initial
              }),
              hub.events
            )
          })
        ),

      OpenMic: ({ sessionId, focusAgentId, handsFree }) =>
        Stream.unwrap(hub.openMic({ sessionId, focusAgentId, handsFree })),

      PushAudio: ({ sessionId, chunk }) => hub.pushAudio(sessionId, chunk),

      CloseMic: ({ sessionId }) => hub.closeMic(sessionId),

      SendSpokenText: ({ text, focusAgentId }) =>
        Effect.gen(function*() {
          yield* recordUser(text, focusAgentId)
          const res = yield* hub.handleSpokenText({ text, focusAgentId })
          if (res.receipt) yield* recordAction(res.receipt)
          return res
        }),

      RequestMore: ({ agentId }) =>
        hub.requestMore(agentId).pipe(Effect.map((accepted) => ({ accepted }))),

      HearWaiting: ({ agentId }) =>
        hub.hearWaiting(agentId).pipe(Effect.map((accepted) => ({ accepted }))),

      Interrupt: ({ agentId, interruptThread }) =>
        Effect.gen(function*() {
          const res = yield* hub.interruptActive({ agentId, interruptThread })
          if (res.receipt) yield* recordAction(res.receipt)
          return res
        }),

      RespondPending: ({ agentId, requestId, kind, decision, answer, heardText }) =>
        Effect.gen(function*() {
          const agents = yield* hub
            .listAgents({ include: [agentId] })
            .pipe(Effect.mapError((e) => new GatewayUnavailable({ reason: e.reason })))
          const agent = agents.find((a) => a.id === agentId)
          if (!agent) return yield* Effect.fail(new AgentNotFound({ agentId }))

          if (kind === "approval") {
            yield* t3.respondApproval({ threadId: agentId, requestId, decision })
          } else {
            yield* t3.answerQuestion({ threadId: agentId, requestId, answer: answer ?? heardText })
          }

          const receipt = new ActionReceipt({
            id: crypto.randomUUID(),
            kind: kind === "approval" ? "approved" : "answered",
            summary:
              kind === "approval"
                ? `${decision === "accept" ? "Approved" : "Declined"} · ${agent.persona.name} (${agent.title})`
                : `Answered ${agent.persona.name} · ${agent.title}`,
            heardText,
            agentId,
            agentName: agent.persona.name,
            environment: config.environment,
            timestampMs: Date.now()
          })
          yield* recordAction(receipt)
          return receipt
        }),

      Speak: ({ voice, lang, text }) => tts.synthesize({ voice, lang, text })
    })
  })
)
