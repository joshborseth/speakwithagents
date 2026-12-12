/**
 * The always-listening voice path through the hub: which captures are answered (addressing,
 * duplicates, echoes), how present the user is, and agents speaking up on their own only when
 * the floor is free.
 */
import { describe, expect, it } from "@effect/vitest"
import {
  AgentId,
  type Attention,
  AudioChunk,
  type GatewayEvent,
  PeerAgent,
  SessionId,
  SpeechError,
  type SttResult
} from "@swa/protocol"
import { Clock, Effect, Fiber, Layer, Stream } from "effect"
import { AgentBriefs } from "../src/agents/AgentBriefs.ts"
import { TurnDeliveries } from "../src/cluster/TurnDeliveries.ts"
import { GatewayHub } from "../src/rpc/GatewayHub.ts"
import { FakeSttLive } from "../src/speech/Stt.ts"
import { FakeTtsLive, Tts } from "../src/speech/Tts.ts"
import type { AddressInput } from "../src/t3/Addressing.ts"
import type { HostRouteResult } from "../src/t3/HostRouter.ts"
import type { T3MilestoneEvent } from "../src/t3/T3Client.ts"
import { eventually, hubLayer, JournalRecorder, presentAs, Recorder } from "./helpers.ts"

const george = AgentId.make("thread-george")
const michael = AgentId.make("thread-michael")

/** STT that returns whatever the test last set. */
class Said {
  text = "Nova, how is everyone doing?"
  readonly layer = FakeSttLive(() => this.text)
}

const pcmFrame = () => new AudioChunk({ seq: 0, pcm16: new Uint8Array(6_400), sampleRate: 16_000, final: true })

let sessions = 0
/** One utterance from an always-listening app: open, audio, close; returns its final result. */
const capture = (
  hub: GatewayHub["Service"],
  options: {
    readonly attention?: Attention
    readonly clientId?: string
    readonly primary?: boolean
    readonly peers?: ReadonlyArray<PeerAgent>
  } = {}
) =>
  Effect.gen(function*() {
    const sessionId = SessionId.make(`s-${++sessions}`)
    const results = yield* hub.openMic({
      sessionId,
      focusAgentId: null,
      handsFree: true,
      clientId: options.clientId ?? "phone",
      attention: options.attention ?? "ambient",
      ...(options.primary !== undefined ? { primary: options.primary } : {}),
      ...(options.peers ? { peers: options.peers } : {})
    })
    const collected = yield* Effect.forkScoped(Stream.runCollect(results))
    yield* hub.pushAudio(sessionId, pcmFrame())
    yield* hub.closeMic(sessionId)
    return (yield* Fiber.join(collected)).at(-1) as SttResult
  })

const recordAll = (hub: GatewayHub["Service"], into: Array<GatewayEvent>) =>
  Effect.gen(function*() {
    yield* Effect.forkScoped(hub.events.pipe(Stream.runForEach((e) => Effect.sync(() => void into.push(e)))))
    yield* Effect.yieldNow
  })

type Started = Extract<GatewayEvent, { _tag: "UtteranceStarted" }>
const started = (events: ReadonlyArray<GatewayEvent>): Array<Started> =>
  events.filter((e): e is Started => e._tag === "UtteranceStarted")

const settled = (threadId: AgentId, runId: string): T3MilestoneEvent => ({
  _tag: "RunSettled",
  threadId,
  runId,
  outcome: "completed"
})
const needsInput = (threadId: AgentId, requestId: string): T3MilestoneEvent => ({
  _tag: "NeedsInput",
  threadId,
  requestId,
  kind: "approval"
})

/** TTS that sends one chunk and then keeps "playing" until interrupted. */
const endlessTts = Layer.succeed(Tts, {
  provider: "endless",
  synthesize: () =>
    Stream.concat(
      Stream.succeed(new AudioChunk({ seq: 0, pcm16: new Uint8Array(4), sampleRate: 24_000, final: false })),
      Stream.never
    )
})

const hostLine = (text: string, extra: Partial<HostRouteResult> = {}): HostRouteResult => ({
  speaker: "host",
  agent: null,
  narration: { shortSpoken: text, fullSpoken: text, canExpandMore: false, attachments: [] },
  receipt: null,
  ...extra
})

const pause = (ms: number) => Effect.sleep(`${ms} millis`)

describe("addressing in the mic path", () => {
  it.live("ambient speech that names nobody is left alone: no events, no log, nothing said", () => {
    const said = new Said()
    said.text = "I think I need another coffee"
    const journal = new JournalRecorder()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const result = yield* capture(hub)
      expect(result).toMatchObject({ text: "", handled: false, ignoredReason: "not_addressed" })
      yield* pause(100)
      expect(events).toEqual([])
      expect(journal.entries).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer, journal })))
  })

  it.live("the orchestrator's name is answered on the primary gateway only", () => {
    const said = new Said()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      expect(yield* capture(hub, { primary: false })).toMatchObject({ text: "", handled: false, ignoredReason: "not_primary" })
      expect(events).toEqual([])
      const answered = yield* capture(hub, { primary: true })
      expect(answered).toMatchObject({ text: "Nova, how is everyone doing?", handled: true })
      expect(events.some((e) => e._tag === "HostThinking")).toBe(true)
      const host = started(events).find((e) => e.speaker === "host")
      expect(host?.agentName).toBe("Nova")
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer })))
  })

  it.live("an utterance naming an agent on the other gateway is left to that gateway", () => {
    const said = new Said()
    said.text = "Nova, Zed, rebase onto main"
    const peer = new PeerAgent({ name: "Zed", environment: "personal", title: "Rebase", projectName: "Web", status: "working" })
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      expect(yield* capture(hub, { peers: [peer] })).toMatchObject({ handled: false, ignoredReason: "peer_agent" })
      expect(events).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer })))
  })

  it.live("a follow-up is routed with how it was addressed, and shown only once it is answered", () => {
    const said = new Said()
    said.text = "and check the retries too"
    const calls: Array<{ readonly via: unknown; readonly peers: unknown }> = []
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const result = yield* capture(hub, { attention: "followUp" })
      expect(result).toMatchObject({ text: "and check the retries too", handled: true })
      expect(calls.map((c) => c.via)).toEqual(["followUp"])
      const thinking = events.findIndex((e) => e._tag === "HostThinking")
      expect(thinking).toBeGreaterThanOrEqual(0)
      expect(started(events).map((e) => e.text)).toEqual(["On it."])
    }).pipe(
      Effect.scoped,
      Effect.provide(hubLayer({
        stt: said.layer,
        router: () => ({
          routeUtterance: (args) => Effect.sync(() => (calls.push({ via: args.via, peers: args.peers }), hostLine("On it.")))
        })
      }))
    )
  })

  it.live("a follow-up the router calls side speech is left alone with nothing shown or logged", () => {
    const said = new Said()
    said.text = "no I was talking to Sam"
    const journal = new JournalRecorder()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const result = yield* capture(hub, { attention: "followUp" })
      expect(result).toMatchObject({ text: "", handled: false, ignoredReason: "side_speech" })
      yield* pause(100)
      expect(events.filter((e) => e._tag === "HostThinking" || e._tag === "UtteranceStarted")).toEqual([])
      expect(journal.entries).toEqual([])
    }).pipe(
      Effect.scoped,
      Effect.provide(hubLayer({
        stt: said.layer,
        journal,
        router: () => ({ routeUtterance: () => Effect.succeed(hostLine("", { ignored: true })) })
      }))
    )
  })

  it.live("the same utterance from two devices in one room is answered once", () => {
    const said = new Said()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const open = (clientId: string, id: string) =>
        Effect.gen(function*() {
          const sessionId = SessionId.make(id)
          const results = yield* hub.openMic({ sessionId, focusAgentId: null, handsFree: true, clientId, attention: "ambient" })
          const fiber = yield* Effect.forkScoped(Stream.runCollect(results))
          yield* hub.pushAudio(sessionId, pcmFrame())
          return { sessionId, fiber }
        })
      const mac = yield* open("mac", "dup-mac")
      const phone = yield* open("phone", "dup-phone")
      yield* hub.closeMic(mac.sessionId)
      yield* hub.closeMic(phone.sessionId)
      expect((yield* Fiber.join(mac.fiber)).at(-1)).toMatchObject({ handled: true })
      expect((yield* Fiber.join(phone.fiber)).at(-1)).toMatchObject({ handled: false, ignoredReason: "duplicate" })
      expect(events.filter((e) => e._tag === "HostThinking")).toHaveLength(1)
      // The same device saying something again is a new utterance.
      expect(yield* capture(hub, { clientId: "mac" })).toMatchObject({ handled: true })
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer })))
  })

  it.live("the echo guard is given what the gateway just said", () => {
    const seen: Array<AddressInput> = []
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* hub.hearWaiting(george)
      yield* eventually(Effect.sync(() => events.some((e) => e._tag === "UtteranceEnded")))
      const spoken = started(events)[0]!.text
      const result = yield* capture(hub)
      expect(result).toMatchObject({ handled: false, ignoredReason: "echo" })
      expect(seen[0]?.recentSpoken).toEqual([spoken])
      expect(seen[0]?.orchestratorNames).toEqual(["nova", "novah", "nova's"])
      expect(seen[0]?.agents.some((a) => a.id === george)).toBe(true)
    }).pipe(
      Effect.scoped,
      Effect.provide(hubLayer({ decide: (input) => (seen.push(input), { _tag: "Ignore", reason: "echo" }) }))
    )
  })

  it.live("typed text is always handled", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const res = yield* hub.handleSpokenText({ text: "I think I need another coffee", focusAgentId: null })
      expect(res.accepted).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(hubLayer())))
})

describe("presence", () => {
  it.live("the most present subscribed client counts; SetHandsFree maps to live and hold-everything", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      // Nobody subscribed: muted, whatever a client says.
      expect(yield* hub.setPresence("phone", "live")).toBe("muted")
      const mac = yield* Effect.forkScoped(Stream.runDrain(hub.subscribe("mac")))
      yield* eventually(Effect.map(hub.setPresence("mac", "focus"), (p) => p === "focus"))
      expect(yield* hub.setPresence("mac", "muted")).toBe("muted")
      expect(yield* hub.setHandsFree("mac", true)).toBe(true)
      expect(yield* hub.setPresence("mac", "live")).toBe("live")
      // An old push-to-talk app holds every update (it hears them through HearWaiting).
      expect(yield* hub.setHandsFree("mac", false)).toBe(false)
      expect(yield* hub.setPresence("other", "live")).toBe("muted")
      expect(yield* hub.setPresence("mac", "muted")).toBe("muted")
      // An old app's OpenMic sets presence from handsFree (only when it sends no attention).
      yield* hub.openMic({ sessionId: SessionId.make("legacy"), focusAgentId: null, handsFree: true })
      expect(yield* hub.setPresence("mac", "muted")).toBe("live")
      // The last subscription ends: back to muted, and the legacy setting goes too.
      yield* Fiber.interrupt(mac)
      expect(yield* hub.setPresence("other", "live")).toBe("muted")
      // A client that subscribes and has not said yet holds everything: it may be a muted app
      // that reconnected and has not sent SetPresence.
      const again = yield* Effect.forkScoped(Stream.runDrain(hub.subscribe("mac")))
      yield* eventually(Effect.map(hub.setPresence("mac", "live"), (p) => p === "live"))
      yield* Fiber.interrupt(again)
      const third = yield* Effect.forkScoped(Stream.runDrain(hub.subscribe("mac")))
      yield* Effect.sleep("50 millis")
      expect(yield* hub.setPresence("other", "live")).toBe("muted")
      yield* Fiber.interrupt(third)
    }).pipe(Effect.scoped, Effect.provide(hubLayer())))
})

describe("the announcer", () => {
  it.live("never speaks over an open capture; speaks once the floor frees, name first and unprompted", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      const sessionId = SessionId.make("talking")
      yield* hub.openMic({ sessionId, focusAgentId: null, handsFree: true, clientId: "phone", attention: "ambient" })
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      yield* pause(200)
      expect(started(events)).toEqual([])
      // The capture closes with nothing in it: the floor frees and George speaks up.
      yield* hub.closeMic(sessionId)
      yield* eventually(Effect.sync(() => started(events).length === 1))
      const line = started(events)[0]!
      expect(line).toMatchObject({ speaker: "agent", agentName: "George", unprompted: true })
      expect(line.text.startsWith("George here. ")).toBe(true)
      yield* eventually(deliveries.pending(george).pipe(Effect.map((p) => p === null)))
    }).pipe(Effect.scoped, Effect.provide(hubLayer())))

  it.live("never speaks over other speech; speaks after it stops", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      yield* hub.hearWaiting(michael) // keeps playing (endless TTS)
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      yield* pause(200)
      expect(started(events)).toHaveLength(1)
      yield* hub.interruptActive({ agentId: null, interruptThread: false })
      yield* eventually(Effect.sync(() => started(events).length === 2))
      expect(started(events)[1]).toMatchObject({ agentName: "George", unprompted: true })
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ tts: endlessTts }))))

  it.live("in focus only what needs the user speaks up", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "focus")
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      yield* pause(300)
      expect(started(events)).toEqual([])
      // The app still hears about it (status, unheard text) to update its roster.
      expect(events.some((e) => e._tag === "AgentUpdated" && e.agent.id === george && e.agent.unheardSummary !== undefined))
        .toBe(true)
      yield* hub.handleMilestone(needsInput(michael, "req-m-1"))
      yield* eventually(Effect.sync(() => started(events).length === 1))
      expect(started(events)[0]).toMatchObject({ agentName: "Michael", unprompted: true })
      expect(events.some((e) => e._tag === "AgentWaiting")).toBe(true)
      yield* pause(300)
      expect(started(events)).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(hubLayer())))

  it.live("muted holds everything; coming back speaks one or two updates each in its own voice", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* Effect.forkScoped(Stream.runDrain(hub.subscribe("phone")))
      yield* eventually(Effect.map(hub.setPresence("phone", "muted"), () => true))
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      yield* hub.handleMilestone(needsInput(michael, "req-m-1"))
      yield* pause(300)
      expect(started(events)).toEqual([])
      // Back in focus: the catch-up covers everything held, needs-you first.
      expect(yield* hub.setPresence("phone", "focus")).toBe("focus")
      yield* eventually(Effect.sync(() => started(events).length === 2), 8_000)
      expect(started(events).map((e) => e.agentName)).toEqual(["Michael", "George"])
      expect(started(events).every((e) => e.unprompted === true)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(hubLayer())))

  it.live("three or more held updates become one orchestrator catch-up", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* Effect.forkScoped(Stream.runDrain(hub.subscribe("phone")))
      yield* eventually(Effect.map(hub.setPresence("phone", "muted"), () => true))
      // A third listed agent (which threads get a persona depends on the environment's pool).
      const third = (yield* hub.listAgents()).find((a) => a.id !== george && a.id !== michael)!
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      yield* hub.handleMilestone(settled(third.id, "run-3-1"))
      yield* hub.handleMilestone(needsInput(michael, "req-m-1"))
      yield* hub.setPresence("phone", "live")
      yield* eventually(Effect.sync(() => started(events).length === 1))
      const line = started(events)[0]!
      expect(line).toMatchObject({ speaker: "host", agentName: "Nova", unprompted: true })
      expect(line.text.startsWith("While you were away: Michael")).toBe(true)
      expect(line.text).toContain("George")
      expect(line.text).toContain(third.persona.name)
      expect(line.text.endsWith("Say a name to hear more.")).toBe(true)
      for (const id of [george, third.id, michael]) {
        yield* eventually(deliveries.pending(id).pipe(Effect.map((p) => p === null)))
      }
      yield* pause(300)
      expect(started(events)).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(hubLayer())))

  it.live("a line cut off by a capture that was not for the agents is played again, once", () => {
    const said = new Said()
    said.text = "I think I need another coffee"
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      yield* hub.hearWaiting(george)
      const first = started(events)[0]!
      expect(yield* capture(hub)).toMatchObject({ handled: false })
      yield* eventually(Effect.sync(() => started(events).length === 2))
      expect(started(events)[1]!.text).toBe(first.text)
      // Cut off again by side speech: not replayed a second time.
      yield* capture(hub)
      yield* pause(300)
      expect(started(events)).toHaveLength(2)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer, tts: endlessTts })))
  })

  it.live("a line cut off by an answered utterance is not played again", () => {
    const said = new Said()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      yield* hub.hearWaiting(george)
      const first = started(events)[0]!
      expect(yield* capture(hub)).toMatchObject({ handled: true })
      yield* pause(300)
      expect(started(events).filter((e) => e.text === first.text)).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer, tts: endlessTts })))
  })
})

describe("requests only the hub can do", () => {
  it.live("a presence request is published; going quiet says nothing, the others speak", () => {
    const said = new Said()
    let presence: "muted" | "focus" = "muted"
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* capture(hub)
      expect(events.filter((e) => e._tag === "PresenceRequested")).toEqual([{ _tag: "PresenceRequested", presence: "muted" }])
      expect(started(events)).toEqual([])
      presence = "focus"
      yield* capture(hub)
      expect(events.filter((e) => e._tag === "PresenceRequested").at(-1)).toEqual({ _tag: "PresenceRequested", presence: "focus" })
      expect(started(events).map((e) => e.text)).toEqual(["Holding updates."])
    }).pipe(
      Effect.scoped,
      Effect.provide(hubLayer({
        stt: said.layer,
        router: () => ({
          routeUtterance: () =>
            Effect.sync(() =>
              hostLine(presence === "muted" ? "Going quiet." : "Holding updates.", { request: { _tag: "Presence", presence } })
            )
        })
      }))
    )
  })

  it.live("catch me up speaks everything waiting, or the router's line when nothing is", () => {
    const said = new Said()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* capture(hub)
      expect(started(events).map((e) => e.text)).toEqual(["Nothing new."])
      // One update held (nobody is subscribed, so nothing is spoken unasked).
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      yield* capture(hub)
      yield* eventually(Effect.sync(() => started(events).length === 2))
      const line = started(events)[1]!
      expect(line).toMatchObject({ speaker: "host", agentName: "Nova" })
      expect(line.text).toBe("George finished. Say a name to hear more.")
      yield* eventually(deliveries.pending(george).pipe(Effect.map((p) => p === null)))
    }).pipe(
      Effect.scoped,
      Effect.provide(hubLayer({
        stt: said.layer,
        router: () => ({ routeUtterance: () => Effect.succeed(hostLine("Nothing new.", { request: { _tag: "CatchUp" } })) })
      }))
    )
  })
})

describe("held updates are heard only by someone who can hear them", () => {
  it.live("a client that has not said how present it is holds everything; reconnecting while muted marks nothing heard", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      const first = yield* Effect.forkScoped(Stream.runDrain(hub.subscribe("phone")))
      yield* pause(50)
      expect(yield* hub.setPresence("phone", "muted")).toBe("muted")
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      yield* hub.handleMilestone(needsInput(michael, "req-m-1"))
      // The muted app drops off and comes back; its SetPresence has not arrived yet.
      yield* Fiber.interrupt(first)
      yield* Effect.forkScoped(Stream.runDrain(hub.subscribe("phone")))
      yield* pause(400)
      expect(started(events)).toEqual([])
      expect(yield* deliveries.pending(george)).not.toBeNull()
      expect(yield* deliveries.pending(michael)).not.toBeNull()
      // It says muted: still nothing. Only saying live (or focus) catches up.
      expect(yield* hub.setPresence("phone", "muted")).toBe("muted")
      yield* pause(200)
      expect(started(events)).toEqual([])
      yield* hub.setPresence("phone", "live")
      yield* eventually(Effect.sync(() => started(events).length === 2), 8_000)
      expect(started(events).map((e) => e.agentName)).toEqual(["Michael", "George"])
    }).pipe(Effect.scoped, Effect.provide(hubLayer())))

  it.live("an old app that turns hands-free off holds updates; turning it on catches up", () =>
    Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* Effect.forkScoped(Stream.runDrain(hub.subscribe("old")))
      yield* pause(50)
      expect(yield* hub.setHandsFree("old", false)).toBe(false)
      yield* hub.handleMilestone(needsInput(michael, "req-m-1"))
      yield* pause(300)
      expect(started(events)).toEqual([])
      expect(yield* hub.setHandsFree("old", true)).toBe(true)
      yield* eventually(Effect.sync(() => started(events).length === 1))
      expect(started(events)[0]).toMatchObject({ agentName: "Michael", unprompted: true })
    }).pipe(Effect.scoped, Effect.provide(hubLayer())))

  it.live("going quiet while a held update is on its way stops it before it starts", () => {
    // Listings are slow, so the announcer is still looking the update up when the user mutes.
    const slowBriefs = Layer.succeed(AgentBriefs, {
      forThreads: () => Effect.as(Effect.sleep("400 millis"), new Map())
    })
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      yield* pause(200)
      expect(yield* hub.setPresence("phone", "muted")).toBe("muted")
      yield* pause(800)
      expect(started(events)).toEqual([])
      expect(yield* deliveries.pending(george)).not.toBeNull()
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ briefs: slowBriefs })))
  })
})

describe("a TTS that produces nothing", () => {
  it.live("leaves the update unheard and tries again later, not at once", () => {
    let failing = true
    let calls = 0
    const flakyTts = Layer.effect(
      Tts,
      Effect.map(Effect.service(Tts), (inner): Tts["Service"] => ({
        ...inner,
        synthesize: (args) => {
          calls++
          return failing ? Stream.fail(new SpeechError({ stage: "tts", reason: "Kokoro is down" })) : inner.synthesize(args)
        }
      }))
    ).pipe(Layer.provide(FakeTtsLive))
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      yield* eventually(Effect.sync(() => started(events).length === 1))
      yield* pause(1_000)
      // Not heard, and not retried in a spin.
      expect(yield* deliveries.pending(george)).not.toBeNull()
      expect(calls).toBe(1)
      failing = false
      yield* eventually(Effect.sync(() => started(events).length === 2), 6_000)
      yield* eventually(deliveries.pending(george).pipe(Effect.map((p) => p === null)))
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ tts: flakyTts })))
  })

  it.live("a requested update that does not play stays waiting", () => {
    const deadTts = Layer.succeed(Tts, {
      provider: "dead",
      synthesize: () => Stream.fail(new SpeechError({ stage: "tts", reason: "Kokoro is down" }))
    })
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      // Nobody subscribed: the update is held, then asked for.
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      expect(yield* deliveries.pending(george)).not.toBeNull()
      expect(yield* hub.hearWaiting(george)).toBe(false)
      expect(yield* deliveries.pending(george)).not.toBeNull()
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ tts: deadTts })))
  })
})

describe("the gateway's own speech, and answering what it just asked", () => {
  it.live("words from a line still playing when the capture opened are the speaker, however few", () => {
    const said = new Said()
    said.text = "George, approve."
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* hub.handleSpokenText({ text: "what does George need", focusAgentId: null })
      expect(started(events).map((e) => e.text)).toEqual(["George needs your approval. Say George, approve, or George, decline."])
      expect(yield* capture(hub, { attention: "followUp" })).toMatchObject({ handled: false, ignoredReason: "echo" })
      // Once the line is over, saying the same words is the user.
      yield* hub.interruptActive({ agentId: null, interruptThread: false })
      yield* pause(500)
      expect(yield* capture(hub, { attention: "followUp" })).toMatchObject({ handled: true })
    }).pipe(
      Effect.scoped,
      Effect.provide(hubLayer({
        stt: said.layer,
        tts: endlessTts,
        router: () => ({
          routeUtterance: () => Effect.succeed(hostLine("George needs your approval. Say George, approve, or George, decline."))
        })
      }))
    )
  })

  it.live("right after an agent asks for approval, a bare 'approve' is for it", () => {
    const said = new Said()
    said.text = "approve"
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      yield* hub.handleMilestone(needsInput(george, "req-george-1"))
      yield* eventually(Effect.sync(() => started(events).length === 1))
      expect(started(events)[0]).toMatchObject({ agentName: "George", unprompted: true })
      yield* eventually(Effect.sync(() => events.some((e) => e._tag === "UtteranceEnded")))
      yield* pause(1_200)
      expect(yield* capture(hub, { attention: "followUp" })).toMatchObject({ handled: true })
      const receipt = events.find((e) => e._tag === "ActionExecuted")
      expect(receipt).toMatchObject({ receipt: { kind: "approved", agentName: "George" } })
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer })))
  })

  it.live("after a finished announcement (or anything else last), a bare 'approve' names nobody", () => {
    const said = new Said()
    said.text = "approve"
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      yield* hub.handleMilestone(settled(michael, "run-m-1"))
      yield* eventually(Effect.sync(() => started(events).length === 1))
      expect(started(events)[0]).toMatchObject({ agentName: "Michael", unprompted: true })
      yield* pause(1_200)
      yield* capture(hub, { attention: "followUp" })
      expect(events.some((e) => e._tag === "ActionExecuted")).toBe(false)
      const agents = yield* hub.listAgents()
      expect(agents.find((a) => a.id === george)?.pending?.requestId).toBe("req-george-1")
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer })))
  })

  it.live("deciding whether a capture is for the agents never waits on a slow brief", () => {
    const said = new Said()
    said.text = "I think I need another coffee"
    const slowBriefs = Layer.succeed(AgentBriefs, {
      forThreads: () => Effect.as(Effect.sleep("3 seconds"), new Map())
    })
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const t0 = Date.now()
      expect(yield* capture(hub)).toMatchObject({ handled: false, ignoredReason: "not_addressed" })
      expect(Date.now() - t0).toBeLessThan(1_500)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer, briefs: slowBriefs })))
  })
})

/** The wall clock, `skew.ms` ahead of real time: a test jumps past a window without waiting. */
const skew = { ms: 0 }
const withSkewedClock = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Clock.clockWith((real) => {
    const clock: Clock.Clock = Object.assign(Object.create(real) as Clock.Clock, {
      currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe() + skew.ms,
      currentTimeMillis: Effect.sync(() => real.currentTimeMillisUnsafe() + skew.ms)
    })
    skew.ms = 0
    return body.pipe(Effect.provideService(Clock.Clock, clock))
  })

/** TTS that never produces audio (a line that started but was not heard yet). */
const mutedTts = Layer.succeed(Tts, { provider: "silent", synthesize: () => Stream.never })

describe("a bare answer counts only right after the line that asked", () => {
  /** George's approval line plays to a live app and ends; returns the events. */
  const georgeAsked = Effect.gen(function*() {
    const hub = yield* GatewayHub
    const events: Array<GatewayEvent> = []
    yield* recordAll(hub, events)
    yield* presentAs(hub, "phone", "live")
    yield* hub.handleMilestone(needsInput(george, "req-george-1"))
    yield* eventually(Effect.sync(() => events.some((e) => e._tag === "UtteranceEnded")))
    yield* pause(1_200)
    return { hub, events }
  })
  const approved = (events: ReadonlyArray<GatewayEvent>) =>
    events.some((e) => e._tag === "ActionExecuted" && e.receipt.kind === "approved")

  it.live("past the window after the line, a bare 'yes' approves nothing", () => {
    const said = new Said()
    said.text = "yes"
    return withSkewedClock(Effect.gen(function*() {
      const { events, hub } = yield* georgeAsked
      // Later than the window after the line (say an hour: muted, then a tap to unmute opens
      // the app's follow-up window again), the words are no answer to it.
      skew.ms = 13_000
      yield* capture(hub, { attention: "followUp" })
      yield* pause(300)
      expect(approved(events)).toBe(false)
      expect((yield* hub.listAgents()).find((a) => a.id === george)?.pending?.requestId).toBe("req-george-1")
    })).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer })))
  })

  it.live("inside the window (12 s after the line) it still counts", () => {
    const said = new Said()
    said.text = "yes"
    return withSkewedClock(Effect.gen(function*() {
      const { events, hub } = yield* georgeAsked
      skew.ms = 9_000
      expect(yield* capture(hub, { attention: "followUp" })).toMatchObject({ handled: true })
      yield* eventually(Effect.sync(() => approved(events)))
    })).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer })))
  })

  it.live("a change of the app's presence after the line clears it", () => {
    const said = new Said()
    said.text = "yes"
    return Effect.gen(function*() {
      const { events, hub } = yield* georgeAsked
      yield* hub.setPresence("phone", "muted")
      yield* hub.setPresence("phone", "live")
      yield* capture(hub, { attention: "followUp" })
      yield* pause(300)
      expect(approved(events)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer })))
  })

  it.live("talking over the line while it plays (a barge-in) answers it", () => {
    const said = new Said()
    said.text = "yes"
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      yield* hub.handleMilestone(needsInput(george, "req-george-1"))
      yield* eventually(Effect.sync(() => events.some((e) => e._tag === "UtteranceAudio")))
      // The app waking for this very line (it wakes when a reply starts) keeps it.
      yield* hub.setPresence("phone", "focus")
      expect(yield* capture(hub, { attention: "followUp" })).toMatchObject({ handled: true })
      yield* eventually(Effect.sync(() => approved(events)))
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer, tts: endlessTts })))
  })

  it.live("words over a line none of whose audio reached the app yet are passed as not heard", () => {
    const said = new Said()
    said.text = "yes"
    const contexts: Array<unknown> = []
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      yield* Effect.forkScoped(hub.handleMilestone(needsInput(george, "req-george-1")))
      yield* eventually(Effect.sync(() => started(events).length === 1))
      expect(yield* capture(hub, { attention: "followUp" })).toMatchObject({ handled: true })
      expect(contexts).toEqual([{ lastNeedsInput: { agentId: george, requestId: "req-george-1", heard: false } }])
    }).pipe(
      Effect.scoped,
      Effect.provide(hubLayer({
        stt: said.layer,
        tts: mutedTts,
        router: () => ({
          routeUtterance: (args) =>
            Effect.sync(() => {
              contexts.push(args.context)
              return hostLine("Okay.")
            })
        })
      }))
    )
  })
})

describe("quiet, waking up and the transcript by voice", () => {
  /** One app, subscribed, that has gone quiet (presence muted, microphone still open). */
  const quietApp = (hub: GatewayHub["Service"]) =>
    Effect.gen(function*() {
      yield* presentAs(hub, "phone", "live")
      expect(yield* hub.setPresence("phone", "muted")).toBe("muted")
    })

  it.live("while quiet nothing sounds unasked, yet words to Nova are answered aloud", () => {
    const said = new Said()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* quietApp(hub)
      yield* hub.handleMilestone(needsInput(michael, "req-m-1"))
      yield* pause(300)
      expect(started(events)).toEqual([])
      // No chime either: the catch-up tells the user when they are back.
      expect(events.some((e) => e._tag === "AgentWaiting")).toBe(false)
      expect(yield* capture(hub)).toMatchObject({ handled: true })
      yield* eventually(Effect.sync(() => started(events).length === 1))
      expect(started(events)[0]).toMatchObject({ speaker: "host", agentName: "Nova" })
      expect(started(events)[0]!.text).toMatch(/^Three agents\./)
      // The held update still waits: the app is still quiet.
      yield* pause(300)
      expect(started(events)).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer })))
  })

  it.live("the name alone wakes a quiet app; once it is live again, what was held is caught up on", () => {
    const said = new Said()
    said.text = "Nova."
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* quietApp(hub)
      yield* hub.handleMilestone(settled(george, "run-g-1"))
      yield* hub.handleMilestone(needsInput(michael, "req-m-1"))
      yield* pause(300)
      expect(started(events)).toEqual([])
      expect(yield* capture(hub)).toMatchObject({ handled: true })
      yield* eventually(Effect.sync(() => started(events).length === 1))
      // Spoken while still muted (a prompted reply is never held), and no presence is forced:
      // the app wakes as the reply starts and restores the presence it had before quiet.
      expect(events.filter((e) => e._tag === "PresenceRequested")).toEqual([])
      expect(started(events)[0]).toMatchObject({ speaker: "host", text: "I'm here." })
      expect(started(events)[0]!.unprompted).toBeUndefined()
      yield* pause(300)
      expect(started(events)).toHaveLength(1)
      // The app restores its presence itself; the announcer then catches up, needs-you first.
      expect(yield* hub.setPresence("phone", "live")).toBe("live")
      yield* eventually(Effect.sync(() => started(events).length === 3), 8_000)
      expect(started(events).slice(1).map((e) => e.agentName)).toEqual(["Michael", "George"])
      expect(started(events).slice(1).every((e) => e.unprompted === true)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer })))
  })

  it.live("a reply the user asked for before going quiet is held until they are back", () => {
    const said = new Said()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const deliveries = yield* TurnDeliveries
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      yield* capture(hub)
      yield* eventually(Effect.sync(() => started(events).length === 1))
      expect(yield* hub.setPresence("phone", "muted")).toBe("muted")
      yield* hub.handleMilestone(settled(michael, "run-m-9"))
      yield* pause(300)
      expect(started(events)).toHaveLength(1)
      expect(yield* deliveries.pending(michael)).not.toBeNull()
      yield* hub.setPresence("phone", "live")
      yield* eventually(Effect.sync(() => started(events).length === 2))
      expect(started(events)[1]).toMatchObject({ agentName: "Michael", unprompted: true })
    }).pipe(
      Effect.scoped,
      Effect.provide(hubLayer({
        stt: said.layer,
        router: () => ({
          routeUtterance: () => Effect.succeed(hostLine("Sent to Michael.", { awaitReply: { threadId: michael, runId: "run-m-9" } }))
        })
      }))
    )
  })

  it.live("show and hide are published to the app and answered", () => {
    const said = new Said()
    said.text = "Nova, show me the code"
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      expect(yield* capture(hub)).toMatchObject({ handled: true })
      yield* eventually(Effect.sync(() => started(events).length === 1))
      said.text = "Nova, hide it"
      expect(yield* capture(hub)).toMatchObject({ handled: true })
      yield* eventually(Effect.sync(() => started(events).length === 2))
      expect(events.filter((e) => e._tag === "ViewRequested")).toEqual([
        { _tag: "ViewRequested", view: "transcript" },
        { _tag: "ViewRequested", view: "main" }
      ])
      expect(started(events).map((e) => e.text)).toEqual(["It's on screen.", "Done."])
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer })))
  })
})

describe("several questions, and a free answer, by voice", () => {
  it.live("an agent's questions are asked one at a time; a bare option, then any words, answer them", () => {
    const said = new Said()
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      yield* presentAs(hub, "phone", "live")
      const lineEnded = (text: string) =>
        Effect.gen(function*() {
          yield* eventually(Effect.sync(() => started(events).some((e) => e.text === text)))
          const id = started(events).find((e) => e.text === text)!.utteranceId
          yield* eventually(Effect.sync(() => events.some((e) => e._tag === "UtteranceEnded" && e.utteranceId === id)))
          // The words of a line still playing are the speaker: wait until it is over.
          yield* pause(1_200)
        })
      yield* hub.handleSpokenText({ text: "Michael, use the AskUserQuestion tool to ask me two questions at once.", focusAgentId: null })
      yield* lineEnded("Michael asks: Do you prefer red or blue?")
      said.text = "blue"
      expect(yield* capture(hub, { attention: "followUp" })).toMatchObject({ handled: true })
      yield* lineEnded("Next question. What should the project be called?")
      const next = started(events).find((e) => e.text.startsWith("Next question."))!
      expect(next).toMatchObject({ speaker: "agent", agentName: "Michael" })
      said.text = "Paper Lantern"
      expect(yield* capture(hub, { attention: "followUp" })).toMatchObject({ handled: true })
      yield* lineEnded("Sent your answer to Michael.")
      expect(events.filter((e) => e._tag === "ActionExecuted").map((e) => e._tag === "ActionExecuted" && e.receipt.kind))
        .toEqual(["interrupted", "answered"])
      const agents = yield* hub.listAgents()
      expect(agents.find((a) => a.id === michael)?.pending ?? null).toBeNull()
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer })))
  })
})

describe("every handled utterance gets an answer", () => {
  it.live("the Host leaving words said to Nova alone still gets a short reply, never silence", () => {
    const said = new Said()
    said.text = "Nova, the weather looks nice today"
    const recorder = new Recorder()
    recorder.hostReply = '{"action":"ignore"}'
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      expect(yield* capture(hub)).toMatchObject({ handled: true })
      yield* eventually(Effect.sync(() => started(events).length === 1))
      expect(started(events)[0]).toMatchObject({ speaker: "host", text: "Okay." })
      expect(events.some((e) => e._tag === "ActionExecuted")).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(hubLayer({ stt: said.layer, recorder })))
  })

  it.live("a router that leaves handled words alone, or fails, is still answered aloud", () => {
    const said = new Said()
    let mode: "ignore" | "fail" = "ignore"
    return Effect.gen(function*() {
      const hub = yield* GatewayHub
      const events: Array<GatewayEvent> = []
      yield* recordAll(hub, events)
      expect(yield* capture(hub)).toMatchObject({ handled: true })
      yield* eventually(Effect.sync(() => started(events).length === 1))
      expect(started(events)[0]!.text).toBe("Sorry, I didn't catch that.")
      mode = "fail"
      expect(yield* capture(hub)).toMatchObject({ handled: true })
      yield* eventually(Effect.sync(() => started(events).length === 2))
      expect(started(events)[1]!.text).toBe("Sorry, that didn't work. Try again in a moment.")
      // A follow-up that fails is answered the same way.
      said.text = "and check the retries too"
      expect(yield* capture(hub, { attention: "followUp" })).toMatchObject({ handled: true })
      yield* eventually(Effect.sync(() => started(events).length === 3))
      expect(started(events)[2]!.text).toBe("Sorry, that didn't work. Try again in a moment.")
    }).pipe(
      Effect.scoped,
      Effect.provide(hubLayer({
        stt: said.layer,
        router: () => ({
          routeUtterance: () =>
            mode === "ignore"
              ? Effect.succeed(hostLine("", { ignored: true }))
              : Effect.fail(new SpeechError({ stage: "host", reason: "T3 is down" }))
        })
      }))
    )
  })
})
