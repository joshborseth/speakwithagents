import {
  type ActionReceipt,
  Agent,
  AgentId,
  type Environment,
  GatewayEvent,
  HOST_MOVEMENT,
  HOST_PERSONA,
  type MovementSignature,
  NotSpokenAttachment,
  PendingQuestion,
  personaById,
  SessionId,
  TranscriptItem,
  type VoicePhase
} from "@swa/protocol"
import { Context, type Duration, Effect, Fiber, Layer, Ref, Schema, type Scope, Stream, SubscriptionRef } from "effect"
import { Event, Machine, State } from "effect-machine"
import { AudioBridge } from "../services/AudioBridge.ts"
import { FeedbackService } from "../services/FeedbackService.ts"
import { GatewayClient } from "../services/GatewayClient.ts"
import { GlobalHotkeyService } from "../services/GlobalHotkeyService.ts"
import { LiveActivityService } from "../services/LiveActivityService.ts"
import { Nocturne, phaseLabel } from "../theme/Nocturne.ts"

const mustPersona = (id: string) => personaById(id) ?? HOST_PERSONA

export const DEMO_AGENTS: ReadonlyArray<Agent> = [
  new Agent({
    id: AgentId.make("agent-heart"),
    projectId: "proj-blog",
    projectName: "Personal Blog",
    title: "Blog image pipeline",
    environment: "personal",
    persona: mustPersona("heart"),
    status: "done",
    pending: null,
    hasMoreDetail: true,
    updatedAtMs: 1730000100000
  }),
  new Agent({
    id: AgentId.make("agent-bella"),
    projectId: "proj-recipe",
    projectName: "Recipe App",
    title: "Recipe app onboarding",
    environment: "personal",
    persona: mustPersona("bella"),
    status: "working",
    pending: null,
    hasMoreDetail: false,
    updatedAtMs: 1730000150000
  }),
  new Agent({
    id: AgentId.make("agent-puck"),
    projectId: "proj-home",
    projectName: "Home Dashboard",
    title: "Home dashboard tiles",
    environment: "personal",
    persona: mustPersona("puck"),
    status: "waiting",
    pending: new PendingQuestion({
      requestId: "req-puck-1",
      kind: "user_input",
      summary: "Keep the weather tile compact or show a 5-day strip?",
      options: ["Compact", "5-day strip"]
    }),
    hasMoreDetail: true,
    updatedAtMs: 1730000200000
  }),
  new Agent({
    id: AgentId.make("agent-michael"),
    projectId: "proj-billing",
    projectName: "Billing",
    title: "Billing webhook fix",
    environment: "work",
    persona: mustPersona("michael"),
    status: "working",
    pending: null,
    hasMoreDetail: true,
    updatedAtMs: 1730000250000
  }),
  new Agent({
    id: AgentId.make("agent-emma"),
    projectId: "proj-sso",
    projectName: "Identity",
    title: "SSO login redirect",
    environment: "work",
    persona: mustPersona("emma"),
    status: "error",
    pending: null,
    hasMoreDetail: true,
    updatedAtMs: 1730000300000
  }),
  new Agent({
    id: AgentId.make("agent-george"),
    projectId: "proj-auth",
    projectName: "Core Auth",
    title: "Auth refactor",
    environment: "work",
    persona: mustPersona("george"),
    status: "waiting",
    pending: new PendingQuestion({
      requestId: "req-george-1",
      kind: "approval",
      summary: "Session token format changed — review before merge?",
      options: ["Approve", "Review diff"]
    }),
    hasMoreDetail: true,
    updatedAtMs: 1730000350000
  })
]

export const DEMO_TRANSCRIPT: ReadonlyArray<TranscriptItem> = [
  new TranscriptItem({
    id: "tx-1",
    speaker: "you",
    agentId: null,
    agentName: "You",
    threadTitle: "",
    environment: null,
    colorHex: Nocturne.colors.you,
    text: "What's George up to? Did the migration run on staging?",
    canExpandMore: false,
    attachments: [],
    timestampMs: 1730000310000
  }),
  new TranscriptItem({
    id: "tx-2",
    speaker: "host",
    agentId: null,
    agentName: "Host",
    threadTitle: "Routing",
    environment: null,
    colorHex: HOST_PERSONA.colorHex,
    text: "George finished the auth refactor. Here he is.",
    canExpandMore: false,
    attachments: [],
    timestampMs: 1730000315000
  }),
  new TranscriptItem({
    id: "tx-3",
    speaker: "agent",
    agentId: AgentId.make("agent-george"),
    agentName: "George",
    threadTitle: "Auth refactor",
    environment: "work",
    colorHex: mustPersona("george").colorHex,
    text: "The auth refactor is done. All forty-two tests pass, though I changed the session token format — want to review before I merge?",
    canExpandMore: true,
    attachments: [
      new NotSpokenAttachment({
        kind: "diff",
        label: "diff · src/auth/session.ts",
        body: [
          "@@ -18,7 +18,9 @@ export function issueSession(user)",
          '-  const token = randomBytes(32).toString("hex");',
          "+  const token = signToken({ sub: user.id, iat: Date.now() });",
          "   await sessions.insert({ userId: user.id, token });"
        ].join("\n")
      })
    ],
    timestampMs: 1730000320000
  })
]

export const VoiceState = State({
  Idle: {},
  Listening: {},
  Thinking: {},
  HostSpeaking: {},
  AgentSpeaking: {},
  Waiting: {},
  HandsFree: {},
  Offline: {}
})
export type VoiceState = typeof VoiceState.Type

export const VoiceEvent = Event({
  PressedTalk: {},
  ReleasedTalk: {},
  ToggledHandsFree: {},
  FocusedAgent: { agentId: Schema.NullOr(AgentId) },
  GatewayEventReceived: { event: GatewayEvent },
  PlaybackEnded: {},
  RequestedMore: { agentId: Schema.NullOr(AgentId) },
  TappedWaitingBanner: { agentId: AgentId },
  ConnectionChanged: { connected: Schema.Boolean },
  ClearedReceipt: { receiptId: Schema.String },
  SessionReset: { mode: Schema.Literals(["demo", "live", "none"]), connected: Schema.Boolean }
})
export type VoiceEvent = typeof VoiceEvent.Type

export interface VoiceSnapshot {
  readonly phase: VoicePhase
  readonly focusedAgentId: AgentId | null
  readonly agents: ReadonlyArray<Agent>
  readonly transcript: ReadonlyArray<TranscriptItem>
  readonly activeReceipt: ActionReceipt | null
  readonly activeSpeaker: {
    readonly kind: "host" | "agent" | "you" | "offline"
    readonly agentId: AgentId | null
    readonly name: string
    readonly threadTitle: string
    readonly environment: Environment | "both" | "offline"
    readonly colorHex: string
    readonly accentHex: string
    readonly movement: MovementSignature
  }
  readonly caption: string
  readonly canExpandMore: boolean
  readonly waitingBannerAgentId: AgentId | null
  readonly bargeInCount: number
  readonly handsFree: boolean
  readonly connected: boolean
}

/**
 * What the session talks to: `demo` plays seeded fake agents and replies by
 * itself, `live` follows the gateway, and `none` is an empty session waiting
 * for the user to configure a gateway or pick demo.
 */
export type SessionMode = "demo" | "live" | "none"

export class VoiceTiming extends Context.Service<VoiceTiming, {
  readonly think: Duration.Input
  readonly speak: Duration.Input
  readonly receiptDuration: Duration.Input
}>()("swa/VoiceTiming") {
  static readonly layer = Layer.succeed(VoiceTiming, {
    think: "600 millis",
    speak: "1500 millis",
    receiptDuration: "3 seconds"
  })
}

const OFFLINE_CAPTION = "Gateway unreachable. Retrying connection…"
const CONNECTING_CAPTION = "Connecting to your gateway…"

interface InternalContext {
  readonly agents: ReadonlyArray<Agent>
  readonly transcript: ReadonlyArray<TranscriptItem>
  readonly activeReceipt: ActionReceipt | null
  readonly focusedAgentId: AgentId | null
  readonly waitingBannerAgentId: AgentId | null
  readonly activeUtteranceId: string | null
  readonly activeSessionId: SessionId | null
  readonly handsFree: boolean
  readonly connected: boolean
  readonly bargeInCount: number
  readonly activeSpeaker: VoiceSnapshot["activeSpeaker"]
  readonly caption: string
  readonly canExpandMore: boolean
  readonly offlineCaption: string
}

const hostSpeaker = (): VoiceSnapshot["activeSpeaker"] => ({
  kind: "host",
  agentId: null,
  name: HOST_PERSONA.name,
  threadTitle: "Routes you to the right agent",
  environment: "both",
  colorHex: HOST_PERSONA.colorHex,
  accentHex: HOST_PERSONA.accentHex,
  movement: HOST_MOVEMENT
})

const youSpeaker = (focusAgent: Agent | undefined): VoiceSnapshot["activeSpeaker"] => ({
  kind: "you",
  agentId: focusAgent?.id ?? null,
  name: "You",
  threadTitle: focusAgent ? `To ${focusAgent.persona.name}` : "Auto routing",
  environment: focusAgent?.environment ?? "both",
  colorHex: Nocturne.colors.you,
  accentHex: Nocturne.colors.youAccent,
  movement: HOST_MOVEMENT
})

const agentSpeaker = (agent: Agent): VoiceSnapshot["activeSpeaker"] => ({
  kind: "agent",
  agentId: agent.id,
  name: agent.persona.name,
  threadTitle: agent.title,
  environment: agent.environment,
  colorHex: agent.persona.colorHex,
  accentHex: agent.persona.accentHex,
  movement: agent.persona.movement
})

const offlineSpeaker = (): VoiceSnapshot["activeSpeaker"] => ({
  kind: "offline",
  agentId: null,
  name: "Disconnected",
  threadTitle: "Gateway unreachable",
  environment: "offline",
  colorHex: Nocturne.colors.offline,
  accentHex: Nocturne.colors.offline,
  movement: HOST_MOVEMENT
})

const buildSnapshot = (phase: VoicePhase, ctx: InternalContext): VoiceSnapshot => {
  const focusAgent = ctx.focusedAgentId
    ? ctx.agents.find((a) => a.id === ctx.focusedAgentId)
    : undefined
  const waitingAgent =
    (ctx.waitingBannerAgentId ? ctx.agents.find((a) => a.id === ctx.waitingBannerAgentId) : undefined) ??
    ctx.agents.find((a) => a.status === "waiting")

  let speaker = ctx.activeSpeaker
  let caption = ctx.caption

  if (phase === "Offline") {
    speaker = offlineSpeaker()
    caption = ctx.offlineCaption
  } else if (phase === "Listening") {
    speaker = youSpeaker(focusAgent)
    if (!caption) {
      caption = focusAgent ? `Listening for ${focusAgent.persona.name}…` : "Listening…"
    }
  } else if (phase === "HandsFree") {
    speaker = youSpeaker(focusAgent)
    caption = "Speak naturally. Updates play automatically."
  } else if (phase === "Idle") {
    speaker = focusAgent ? agentSpeaker(focusAgent) : hostSpeaker()
    if (!caption) {
      caption = focusAgent
        ? `Hold to talk directly to ${focusAgent.persona.name}.`
        : "Hold to talk. The host routes it."
    }
  } else if (phase === "Waiting" && waitingAgent) {
    speaker = agentSpeaker(waitingAgent)
    caption = `Tap the banner above to hear ${waitingAgent.persona.name}.`
  }

  return {
    phase,
    focusedAgentId: ctx.focusedAgentId,
    agents: ctx.agents,
    transcript: ctx.transcript,
    activeReceipt: ctx.activeReceipt,
    activeSpeaker: speaker,
    caption,
    canExpandMore: ctx.canExpandMore,
    waitingBannerAgentId: waitingAgent?.id ?? null,
    bargeInCount: ctx.bargeInCount,
    handsFree: ctx.handsFree,
    connected: ctx.connected
  }
}

const upsertAgent = (agents: ReadonlyArray<Agent>, updated: Agent): ReadonlyArray<Agent> => {
  const idx = agents.findIndex((a) => a.id === updated.id)
  if (idx === -1) return [...agents, updated]
  return agents.map((a, i) => (i === idx ? updated : a))
}

const mergeEnvironmentAgents = (
  current: ReadonlyArray<Agent>,
  environment: Environment,
  incoming: ReadonlyArray<Agent>
): ReadonlyArray<Agent> => {
  const others = current.filter((a) => a.environment !== environment)
  return [...others, ...incoming]
}

interface MachineRuntimeDeps {
  readonly audio: Context.Service.Shape<typeof AudioBridge>
  readonly feedback: Context.Service.Shape<typeof FeedbackService>
  readonly liveActivity: Context.Service.Shape<typeof LiveActivityService>
  readonly hotkey: Context.Service.Shape<typeof GlobalHotkeyService>
  readonly gateway: Context.Service.Shape<typeof GatewayClient>
  readonly timing: Context.Service.Shape<typeof VoiceTiming>
  readonly modeRef: Ref.Ref<SessionMode>
  readonly scope: Scope.Scope
  readonly store: SubscriptionRef.SubscriptionRef<InternalContext>
  readonly snapshotsRef: SubscriptionRef.SubscriptionRef<VoiceSnapshot>
  readonly receiptFiberRef: Ref.Ref<Fiber.Fiber<void> | null>
  readonly sendSelfRef: Ref.Ref<((event: VoiceEvent) => Effect.Effect<void>) | null>
}

class VoiceRuntime extends Context.Service<VoiceRuntime, MachineRuntimeDeps>()("swa/VoiceRuntime") {}

const publishSnapshot = (phase: VoicePhase) =>
  Effect.gen(function*() {
    const rt = yield* VoiceRuntime
    const ctx = yield* SubscriptionRef.get(rt.store)
    const snap = buildSnapshot(phase, ctx)
    yield* SubscriptionRef.set(rt.snapshotsRef, snap)

    const waitingAgents = snap.agents.filter((a) => a.status === "waiting")
    const primaryWaiting =
      (snap.waitingBannerAgentId
        ? waitingAgents.find((a) => a.id === snap.waitingBannerAgentId)
        : undefined) ?? waitingAgents[0]

    yield* rt.liveActivity.sync({
      phase: snap.phase,
      speakerName: snap.activeSpeaker.name,
      threadTitle: snap.activeSpeaker.threadTitle,
      environment: snap.activeSpeaker.environment,
      colorHex: snap.activeSpeaker.colorHex,
      waitingCount: waitingAgents.length,
      waitingAgentName: primaryWaiting?.persona.name ?? null
    })

    yield* rt.hotkey.updateMenuBar({
      waitingCount: waitingAgents.length,
      status: phaseLabel(snap.phase),
      colorHex: snap.activeSpeaker.colorHex
    })
  })

const makeSessionId = (): SessionId =>
  SessionId.make(`sess-${Date.now()}-${Math.floor(Math.random() * 10000)}`)

export const voiceMachine = Machine.make({
  state: VoiceState,
  event: VoiceEvent,
  initial: VoiceState.Idle
})
  // Barge-in: pressing talk while Host or Agent is speaking immediately cuts audio and listens.
  .on([VoiceState.HostSpeaking, VoiceState.AgentSpeaking], VoiceEvent.PressedTalk, () =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      const ctx = yield* SubscriptionRef.get(rt.store)
      const sessionId = makeSessionId()

      yield* rt.audio.stopPlayback
      yield* rt.feedback.bargeInSnap
      yield* rt.gateway.interrupt({
        agentId: ctx.activeSpeaker.agentId,
        interruptThread: false
      })
      yield* rt.audio.startCapture
      yield* SubscriptionRef.update(rt.store, (s) => ({
        ...s,
        activeSessionId: sessionId,
        activeUtteranceId: null,
        bargeInCount: s.bargeInCount + 1,
        caption: "Listening…"
      }))
      yield* publishSnapshot("Listening")
      return VoiceState.Listening
    }))
  // Normal press-to-talk from Idle, Waiting, HandsFree, or Thinking.
  .on(
    [VoiceState.Idle, VoiceState.Waiting, VoiceState.HandsFree, VoiceState.Thinking],
    VoiceEvent.PressedTalk,
    () =>
      Effect.gen(function*() {
        const rt = yield* VoiceRuntime
        const sessionId = makeSessionId()
        yield* rt.feedback.pressToTalkTick
        yield* rt.audio.startCapture
        yield* SubscriptionRef.update(rt.store, (s) => ({
          ...s,
          activeSessionId: sessionId,
          caption: "Listening…"
        }))
        yield* publishSnapshot("Listening")
        return VoiceState.Listening
      })
  )
  // Release talk -> stop mic, notify gateway, enter Thinking.
  .on(VoiceState.Listening, VoiceEvent.ReleasedTalk, () =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      const ctx = yield* SubscriptionRef.get(rt.store)
      const focusAgent = ctx.focusedAgentId
        ? ctx.agents.find((a) => a.id === ctx.focusedAgentId)
        : undefined

      yield* rt.audio.stopCapture
      if (ctx.activeSessionId !== null) {
        yield* rt.gateway.closeMic({ sessionId: ctx.activeSessionId })
      }
      yield* rt.feedback.thinkingPulse
      yield* SubscriptionRef.update(rt.store, (s) => ({
        ...s,
        activeSessionId: null,
        activeSpeaker: {
          ...hostSpeaker(),
          threadTitle: focusAgent ? `Routing to ${focusAgent.persona.name}` : "Routing across threads"
        },
        caption: focusAgent
          ? `Routing to ${focusAgent.persona.name} · ${focusAgent.title}`
          : "Routing across threads…"
      }))
      yield* publishSnapshot("Thinking")
      return VoiceState.Thinking
    }))
  // Playback ended -> return to HandsFree (if enabled) or Idle.
  .on([VoiceState.HostSpeaking, VoiceState.AgentSpeaking], VoiceEvent.PlaybackEnded, () =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      const ctx = yield* SubscriptionRef.updateAndGet(rt.store, (s) => ({
        ...s,
        activeUtteranceId: null
      }))
      const next = ctx.handsFree ? VoiceState.HandsFree : VoiceState.Idle
      yield* publishSnapshot(next._tag)
      return next
    }))
  // Hands-free toggle from any online state.
  .on(
    [
      VoiceState.Idle,
      VoiceState.Waiting,
      VoiceState.HandsFree,
      VoiceState.Thinking,
      VoiceState.HostSpeaking,
      VoiceState.AgentSpeaking
    ],
    VoiceEvent.ToggledHandsFree,
    ({ state }) =>
      Effect.gen(function*() {
        const rt = yield* VoiceRuntime
        if (state._tag === "HandsFree") {
          yield* rt.audio.stopCapture
          yield* SubscriptionRef.update(rt.store, (s) => ({ ...s, handsFree: false }))
          yield* publishSnapshot("Idle")
          return VoiceState.Idle
        }
        yield* rt.feedback.pressToTalkTick
        yield* rt.audio.startCapture
        yield* SubscriptionRef.update(rt.store, (s) => ({ ...s, handsFree: true }))
        yield* publishSnapshot("HandsFree")
        return VoiceState.HandsFree
      })
  )
  // Focus a specific agent (or null for Auto / Host routes).
  .onAny(VoiceEvent.FocusedAgent, ({ event, state }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      yield* SubscriptionRef.update(rt.store, (s) => ({
        ...s,
        focusedAgentId: event.agentId,
        caption: state._tag === "Idle" ? "" : s.caption
      }))
      yield* publishSnapshot(state._tag)
      return state
    }))
  // Silent-tap "More": expands detail WITHOUT opening the microphone or entering Listening.
  .onAny(VoiceEvent.RequestedMore, ({ event, state }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      const ctx = yield* SubscriptionRef.get(rt.store)
      const targetId = event.agentId ?? ctx.activeSpeaker.agentId ?? ctx.focusedAgentId
      yield* rt.gateway.requestMore(targetId)

      if ((yield* Ref.get(rt.modeRef)) === "demo") {
        const targetAgent =
          (targetId ? ctx.agents.find((a) => a.id === targetId) : undefined) ??
          ctx.agents.find((a) => a.persona.id === "george") ??
          ctx.agents[0]
        const expandedText =
          targetAgent?.persona.id === "george"
            ? "Tokens are now signed payloads instead of random hex. Existing sessions migrate on first request, so nobody is logged out. Staging hasn't run yet."
            : `Expanded details for ${targetAgent?.persona.name ?? "Host"}: all checks verified and ready for your decision.`
        const item = new TranscriptItem({
          id: `tx-more-${Date.now()}`,
          speaker: targetAgent ? "agent" : "host",
          agentId: targetAgent?.id ?? null,
          agentName: targetAgent?.persona.name ?? HOST_PERSONA.name,
          threadTitle: targetAgent?.title ?? "Detail",
          environment: targetAgent?.environment ?? null,
          colorHex: targetAgent?.persona.colorHex ?? HOST_PERSONA.colorHex,
          text: expandedText,
          canExpandMore: false,
          attachments: [],
          timestampMs: Date.now()
        })
        yield* SubscriptionRef.update(rt.store, (s) => ({
          ...s,
          transcript: [...s.transcript, item],
          caption: expandedText,
          canExpandMore: false
        }))
        yield* publishSnapshot(state._tag)
      }
      return state
    }))
  // Tapping the floating waiting banner asks the gateway to play the waiting agent's prompt.
  .onAny(VoiceEvent.TappedWaitingBanner, ({ event, state }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      if (state._tag === "Offline") return state
      const ctx = yield* SubscriptionRef.get(rt.store)
      const agent = ctx.agents.find((a) => a.id === event.agentId)
      yield* rt.gateway.hearWaiting(event.agentId)
      yield* SubscriptionRef.update(rt.store, (s) => ({
        ...s,
        focusedAgentId: event.agentId,
        waitingBannerAgentId: event.agentId,
        activeSpeaker: agent ? agentSpeaker(agent) : s.activeSpeaker,
        caption: agent?.pending?.summary ?? `Listening to ${agent?.persona.name ?? "agent"}…`
      }))
      yield* publishSnapshot("Thinking")
      return VoiceState.Thinking
    }))
  // Connection status changes. Only a live session follows the gateway.
  .onAny(VoiceEvent.ConnectionChanged, ({ event, state }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      if ((yield* Ref.get(rt.modeRef)) !== "live") return state
      if (!event.connected) {
        if (state._tag !== "Offline") {
          yield* rt.audio.stopCapture
          yield* rt.audio.stopPlayback
        }
        yield* SubscriptionRef.update(rt.store, (s) => ({
          ...s,
          connected: false,
          // Still connecting for the first time keeps its caption; a lost connection says so.
          offlineCaption: s.connected ? OFFLINE_CAPTION : s.offlineCaption
        }))
        yield* publishSnapshot("Offline")
        return VoiceState.Offline
      }
      yield* SubscriptionRef.update(rt.store, (s) => ({ ...s, connected: true }))
      const next = state._tag === "Offline" ? VoiceState.Idle : state
      yield* publishSnapshot(next._tag)
      return next
    }))
  // Switching between demo, live and no gateway at runtime starts a fresh session.
  .onAny(VoiceEvent.SessionReset, ({ event }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      yield* rt.audio.stopCapture
      yield* rt.audio.stopPlayback
      const receiptFiber = yield* Ref.getAndSet(rt.receiptFiberRef, null)
      if (receiptFiber !== null) yield* Fiber.interrupt(receiptFiber)
      yield* Ref.set(rt.modeRef, event.mode)
      yield* SubscriptionRef.set(rt.store, initialContextFor(event.mode, event.connected))
      const next = event.mode === "live" && !event.connected ? VoiceState.Offline : VoiceState.Idle
      yield* publishSnapshot(next._tag)
      return next
    }))
  // Clear 3-second action receipt once its timer expires.
  .onAny(VoiceEvent.ClearedReceipt, ({ event, state }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime
      yield* SubscriptionRef.update(rt.store, (s) =>
        s.activeReceipt?.id === event.receiptId ? { ...s, activeReceipt: null } : s
      )
      yield* publishSnapshot(state._tag)
      return state
    }))
  // Inbound gateway events.
  .onAny(VoiceEvent.GatewayEventReceived, ({ event: { event: gw }, state }) =>
    Effect.gen(function*() {
      const rt = yield* VoiceRuntime

      switch (gw._tag) {
        case "AgentsSnapshot": {
          yield* SubscriptionRef.update(rt.store, (s) => ({
            ...s,
            agents: mergeEnvironmentAgents(s.agents, gw.environment, gw.agents)
          }))
          yield* publishSnapshot(state._tag)
          return state
        }

        case "AgentUpdated": {
          yield* SubscriptionRef.update(rt.store, (s) => ({
            ...s,
            agents: upsertAgent(s.agents, gw.agent)
          }))
          yield* publishSnapshot(state._tag)
          return state
        }

        case "AgentWaiting": {
          yield* rt.feedback.waitingChime(gw.chime)
          yield* SubscriptionRef.update(rt.store, (s) => ({
            ...s,
            agents: upsertAgent(s.agents, gw.agent),
            waitingBannerAgentId: gw.agent.id,
            activeSpeaker: agentSpeaker(gw.agent),
            caption: gw.spokenPrompt
          }))
          const next =
            state._tag === "Idle" || state._tag === "Waiting" ? VoiceState.Waiting : state
          yield* publishSnapshot(next._tag)
          return next
        }

        case "HostThinking": {
          yield* SubscriptionRef.update(rt.store, (s) => {
            const userTurn = gw.heardText.trim()
              ? new TranscriptItem({
                id: `tx-you-${Date.now()}`,
                speaker: "you",
                agentId: s.focusedAgentId,
                agentName: "You",
                threadTitle: "",
                environment: null,
                colorHex: Nocturne.colors.you,
                text: gw.heardText,
                canExpandMore: false,
                attachments: [],
                timestampMs: Date.now()
              })
              : null
            return {
              ...s,
              transcript: userTurn ? [...s.transcript, userTurn] : s.transcript,
              activeSpeaker: {
                ...hostSpeaker(),
                threadTitle: gw.targetHint ? `Routing to ${gw.targetHint}` : "Routing across threads"
              },
              caption: gw.targetHint ? `Routing to ${gw.targetHint}` : `“${gw.heardText}”`
            }
          })
          yield* publishSnapshot("Thinking")
          return VoiceState.Thinking
        }

        case "UtteranceStarted": {
          const item = new TranscriptItem({
            id: gw.utteranceId,
            speaker: gw.speaker,
            agentId: gw.agentId,
            agentName: gw.agentName,
            threadTitle: gw.threadTitle,
            environment: gw.environment,
            colorHex: gw.colorHex,
            text: gw.text,
            canExpandMore: gw.canExpandMore,
            attachments: gw.attachments,
            timestampMs: Date.now()
          })
          yield* SubscriptionRef.update(rt.store, (s) => ({
            ...s,
            activeUtteranceId: gw.utteranceId,
            transcript: [...s.transcript, item],
            activeSpeaker: {
              kind: gw.speaker,
              agentId: gw.agentId,
              name: gw.agentName,
              threadTitle: gw.threadTitle,
              environment: gw.environment,
              colorHex: gw.colorHex,
              accentHex: gw.accentHex,
              movement: gw.movement
            },
            caption: gw.text,
            canExpandMore: gw.canExpandMore
          }))
          const next = gw.speaker === "host" ? VoiceState.HostSpeaking : VoiceState.AgentSpeaking
          yield* publishSnapshot(next._tag)
          return next
        }

        case "UtteranceAudio": {
          yield* rt.audio.playPcmChunk(gw.chunk)
          return state
        }

        case "UtteranceEnded": {
          const ctx = yield* SubscriptionRef.get(rt.store)
          if (
            (state._tag === "HostSpeaking" || state._tag === "AgentSpeaking") &&
            (ctx.activeUtteranceId === null || ctx.activeUtteranceId === gw.utteranceId)
          ) {
            yield* SubscriptionRef.update(rt.store, (s) => ({ ...s, activeUtteranceId: null }))
            const next = ctx.handsFree ? VoiceState.HandsFree : VoiceState.Idle
            yield* publishSnapshot(next._tag)
            return next
          }
          return state
        }

        case "ActionExecuted": {
          yield* rt.feedback.actionConfirmTick
          yield* SubscriptionRef.update(rt.store, (s) => ({
            ...s,
            activeReceipt: gw.receipt
          }))

          const prevFiber = yield* Ref.get(rt.receiptFiberRef)
          if (prevFiber !== null) {
            yield* Fiber.interrupt(prevFiber)
          }

          const receiptId = gw.receipt.id
          const fiber = yield* Effect.sleep(rt.timing.receiptDuration).pipe(
            Effect.andThen(
              Effect.gen(function*() {
                const send = yield* Ref.get(rt.sendSelfRef)
                if (send !== null) {
                  yield* send(VoiceEvent.ClearedReceipt({ receiptId }))
                }
              })
            ),
            Effect.forkIn(rt.scope)
          )
          yield* Ref.set(rt.receiptFiberRef, fiber)
          yield* publishSnapshot(state._tag)
          return state
        }
      }
    }))
  // Demo-mode Thinking -> Speaking task (no-op outside demo mode).
  .spawn(
    VoiceState.Thinking,
    ({ self }) =>
      Effect.gen(function*() {
        const rt = yield* VoiceRuntime
        if ((yield* Ref.get(rt.modeRef)) !== "demo") return
        yield* Effect.sleep(rt.timing.think)
        const ctx = yield* SubscriptionRef.get(rt.store)
        const target =
          (ctx.focusedAgentId ? ctx.agents.find((a) => a.id === ctx.focusedAgentId) : undefined) ??
          ctx.agents.find((a) => a.persona.id === "george") ??
          ctx.agents[0]
        const utteranceId = `demo-utt-${Date.now()}`
        const event: GatewayEvent = target
          ? {
            _tag: "UtteranceStarted",
            utteranceId,
            speaker: "agent",
            agentId: target.id,
            agentName: target.persona.name,
            threadTitle: target.title,
            environment: target.environment,
            colorHex: target.persona.colorHex,
            accentHex: target.persona.accentHex,
            movement: target.persona.movement,
            text:
              target.pending?.summary ??
              `This is ${target.persona.name}. ${target.title} is moving smoothly — say “more” if you want the full diff.`,
            canExpandMore: true,
            attachments: []
          }
          : {
            _tag: "UtteranceStarted",
            utteranceId,
            speaker: "host",
            agentId: null,
            agentName: HOST_PERSONA.name,
            threadTitle: "Update ready",
            environment: "work",
            colorHex: HOST_PERSONA.colorHex,
            accentHex: HOST_PERSONA.accentHex,
            movement: HOST_MOVEMENT,
            text: "George finished the auth refactor. Want his summary?",
            canExpandMore: false,
            attachments: []
          }
        yield* self.send(VoiceEvent.GatewayEventReceived({ event }))
      }),
    { name: "demo-thinking-reply" }
  )
  // Demo-mode Speaking -> PlaybackEnded task.
  .spawn(
    [VoiceState.HostSpeaking, VoiceState.AgentSpeaking],
    ({ self }) =>
      Effect.gen(function*() {
        const rt = yield* VoiceRuntime
        if ((yield* Ref.get(rt.modeRef)) !== "demo") return
        yield* Effect.sleep(rt.timing.speak)
        yield* self.send(VoiceEvent.PlaybackEnded)
      }),
    { name: "demo-playback-end" }
  )

const initialContextFor = (mode: SessionMode, connected: boolean): InternalContext => {
  const seedAgents = mode === "demo" ? DEMO_AGENTS : []
  const seedTranscript = mode === "demo" ? DEMO_TRANSCRIPT : []
  const initialWaiting =
    seedAgents.find((a) => a.persona.id === "george" && a.status === "waiting") ??
    seedAgents.find((a) => a.status === "waiting")
  return {
    agents: seedAgents,
    transcript: seedTranscript,
    activeReceipt: null,
    focusedAgentId: null,
    waitingBannerAgentId: initialWaiting?.id ?? null,
    activeUtteranceId: null,
    activeSessionId: null,
    handsFree: false,
    connected: mode !== "live" || connected,
    bargeInCount: 0,
    activeSpeaker: hostSpeaker(),
    caption: "Hold to talk. The host routes it.",
    canExpandMore: seedTranscript.some((t) => t.canExpandMore),
    offlineCaption: CONNECTING_CAPTION
  }
}

const makeVoiceSessionEffect = (initialMode: SessionMode) =>
  Effect.gen(function*() {
      const audio = yield* AudioBridge
      const feedback = yield* FeedbackService
      const liveActivity = yield* LiveActivityService
      const hotkey = yield* GlobalHotkeyService
      const gateway = yield* GatewayClient
      const timing = yield* VoiceTiming
      const scope = yield* Effect.scope

      const initialContext = initialContextFor(initialMode, true)
      const modeRef = yield* Ref.make<SessionMode>(initialMode)

      const store = yield* SubscriptionRef.make(initialContext)
      const snapshotsRef = yield* SubscriptionRef.make(buildSnapshot("Idle", initialContext))
      const receiptFiberRef = yield* Ref.make<Fiber.Fiber<void> | null>(null)
      const sendSelfRef = yield* Ref.make<((event: VoiceEvent) => Effect.Effect<void>) | null>(null)

      const actor = yield* Machine.scoped(Machine.spawn(voiceMachine)).pipe(
        Effect.provideService(VoiceRuntime, {
          audio,
          feedback,
          liveActivity,
          hotkey,
          gateway,
          timing,
          modeRef,
          scope,
          store,
          snapshotsRef,
          receiptFiberRef,
          sendSelfRef
        })
      )
      yield* Ref.set(sendSelfRef, (event) => actor.send(event))
      yield* actor.start

      // Wire inbound gateway events into the machine.
      yield* gateway.events.pipe(
        Stream.runForEach((event) => actor.send(VoiceEvent.GatewayEventReceived({ event }))),
        Effect.forkScoped
      )

      // Wire gateway connection changes into the machine.
      yield* gateway.connections.pipe(
        Stream.runForEach((status) =>
          actor.send(
            VoiceEvent.ConnectionChanged({
              connected: status.personalConnected || status.workConnected
            })
          )
        ),
        Effect.forkScoped
      )

      // Wire macOS global hotkeys into the machine.
      yield* hotkey.hotkeyEvents.pipe(
        Stream.runForEach((ev) => {
          switch (ev) {
            case "down":
              return actor.send(VoiceEvent.PressedTalk)
            case "up":
              return actor.send(VoiceEvent.ReleasedTalk)
            case "toggleHandsFree":
              return actor.send(VoiceEvent.ToggledHandsFree)
            case "openWindow":
            case "openSettings":
              return Effect.void
          }
        }),
        Effect.forkScoped
      )

      // Forward captured PCM audio chunks while actively listening.
      yield* audio.pcmChunks.pipe(
        Stream.runForEach((chunk) =>
          Effect.gen(function*() {
            const ctx = yield* SubscriptionRef.get(store)
            if (ctx.activeSessionId !== null) {
              yield* gateway.pushAudio({ sessionId: ctx.activeSessionId, chunk })
            }
          })
        ),
        Effect.forkScoped
      )

      // Let forked stream subscribers attach to their PubSubs before callers emit events.
      yield* Effect.yieldNow
      yield* Effect.yieldNow

      const snapshots = SubscriptionRef.changes(snapshotsRef)

      return {
        send: (event: VoiceEvent) => actor.send(event),
        reset: (mode: SessionMode) =>
          gateway.currentStatus.pipe(
            Effect.flatMap((status) =>
              actor.send(VoiceEvent.SessionReset({
                mode,
                connected: status.personal._tag === "Connected" || status.work._tag === "Connected"
              }))
            )
          ),
        mode: Ref.get(modeRef),
        snapshot: SubscriptionRef.get(snapshotsRef),
        states: Stream.concat(Stream.fromEffect(actor.snapshot), actor.changes),
        snapshots,
        agents: snapshots.pipe(Stream.map((s) => s.agents)),
        transcript: snapshots.pipe(Stream.map((s) => s.transcript)),
        receipt: snapshots.pipe(Stream.map((s) => s.activeReceipt))
      }
    })

/**
 * VoiceSession service exposing the `effect-machine` actor and reactive streams
 * for `effect/ui` Commands and Subscriptions. `reset` switches it between demo,
 * live and no gateway at runtime.
 */
export class VoiceSession extends Context.Service<VoiceSession, {
  readonly send: (event: VoiceEvent) => Effect.Effect<void>
  readonly reset: (mode: SessionMode) => Effect.Effect<void>
  readonly mode: Effect.Effect<SessionMode>
  readonly snapshot: Effect.Effect<VoiceSnapshot>
  readonly states: Stream.Stream<VoiceState>
  readonly snapshots: Stream.Stream<VoiceSnapshot>
  readonly agents: Stream.Stream<ReadonlyArray<Agent>>
  readonly transcript: Stream.Stream<ReadonlyArray<TranscriptItem>>
  readonly receipt: Stream.Stream<ActionReceipt | null>
}>()("swa/VoiceSession") {
  /** Starts empty, for the app: `GatewaySettings` picks demo or live once settings load. */
  static readonly layer = Layer.effect(VoiceSession, makeVoiceSessionEffect("none")).pipe(
    Layer.provide(VoiceTiming.layer)
  )

  static readonly layerLive = Layer.effect(VoiceSession, makeVoiceSessionEffect("live")).pipe(
    Layer.provide(VoiceTiming.layer)
  )

  static readonly layerDemo = Layer.effect(VoiceSession, makeVoiceSessionEffect("demo")).pipe(
    Layer.provide(VoiceTiming.layer)
  )
}
