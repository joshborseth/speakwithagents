import { describe, expect, it } from "@effect/vitest"
import * as Native from "@effect/ui-native/Native"
import { TestDevice } from "@effect/ui-native/testing"
import {
  Agent,
  AgentId,
  type AgentStatus,
  NotSpokenAttachment,
  PendingQuestion,
  personaById,
  TranscriptItem
} from "@swa/protocol"
import { Effect, Layer, Ref, Stream, SubscriptionRef } from "effect"
import { TestClock } from "effect/testing"
import { Locator, Play, TestHost } from "effect/ui/testing"
import { ApplyGatewaySettings, DispatchVoiceAction, Home, ReadPasteboard } from "../src/App.ts"
import { INITIAL_SNAPSHOT, type ScreenSnapshot } from "../src/components/Presence.ts"
import { VoiceSession } from "../src/machine/VoiceMachine.ts"
import { AudioBridge } from "../src/services/AudioBridge.ts"
import { GatewayClient } from "../src/services/GatewayClient.ts"
import { GatewaySettings, type GatewaySettingsState } from "../src/services/GatewaySettings.ts"
import { Pasteboard } from "../src/services/GatewaySettingsStore.ts"
import { GlobalHotkeyService, type HotkeyEvent } from "../src/services/GlobalHotkeyService.ts"
import { Nocturne } from "../src/theme/Nocturne.ts"

const agent = (
  personaId: string,
  status: AgentStatus,
  options: { readonly pending?: boolean } = {}
) =>
  new Agent({
    id: AgentId.make(`agent-${personaId}`),
    projectId: "proj",
    projectName: "Project",
    title: `${personaId} thread`,
    environment: "work",
    persona: personaById(personaId)!,
    status,
    pending: options.pending
      ? new PendingQuestion({ requestId: `req-${personaId}`, kind: "approval", summary: "Approve?", options: [] })
      : null,
    hasMoreDetail: false,
    updatedAtMs: 1
  })

const GEORGE = agent("george", "idle")
const BELLA = agent("bella", "working")
const PUCK = agent("puck", "done")

const snapshotWith = (patch: Partial<ScreenSnapshot>): ScreenSnapshot => ({
  ...INITIAL_SNAPSHOT,
  agents: [GEORGE, BELLA, PUCK],
  ...patch
})

const agentSpeaker = (a: Agent): ScreenSnapshot["activeSpeaker"] => ({
  kind: "agent",
  agentId: a.id,
  name: a.persona.name,
  threadTitle: a.title,
  environment: a.environment,
  colorHex: a.persona.colorHex,
  accentHex: a.persona.accentHex,
  movement: a.persona.movement
})

const liveSettings: Partial<GatewaySettingsState> = {
  mode: "live",
  personalUrl: "wss://gateway.example/rpc?token=0000000000000001",
  status: { personal: { _tag: "Connected" }, work: { _tag: "NotSet" } }
}

/**
 * A voice session the test drives: it publishes the snapshots the test
 * sets and records what the screen sends, built against the app-side
 * contract (`send`, `snapshot`, `snapshots`) rather than the real machine.
 */
const makeSession = (initial: ScreenSnapshot) =>
  Effect.gen(function*() {
    const ref = yield* SubscriptionRef.make(initial)
    const sent = yield* Ref.make<ReadonlyArray<unknown>>([])
    const service = {
      send: (event: unknown) => Ref.update(sent, (list) => [...list, event]),
      reset: () => Effect.void,
      mode: Effect.succeed("live" as const),
      snapshot: SubscriptionRef.get(ref),
      snapshots: SubscriptionRef.changes(ref),
      states: Stream.empty,
      agents: Stream.empty,
      transcript: Stream.empty,
      receipt: Stream.empty
    }
    return {
      layer: Layer.succeed(VoiceSession, service as unknown as VoiceSession["Service"]),
      set: (patch: Partial<ScreenSnapshot>) =>
        SubscriptionRef.update(ref, (s) => ({ ...s, ...patch })).pipe(
          Effect.andThen(TestClock.adjust("1 millis")),
          Effect.andThen(TestHost.settle)
        ),
      sentTags: Effect.map(Ref.get(sent), (list) => list.map((e) => (e as { readonly _tag: string })._tag))
    }
  })

const makeEnv = (
  initial: ScreenSnapshot,
  settingsState: Partial<GatewaySettingsState> = liveSettings
) =>
  Effect.gen(function*() {
    const session = yield* makeSession(initial)
    const audio = yield* AudioBridge.makeFake()
    const hotkey = yield* GlobalHotkeyService.makeFake()
    const settings = yield* GatewaySettings.makeFake(settingsState)
    const pasteboard = yield* Pasteboard.makeFake()
    const gateway = yield* GatewayClient.makeFake()
    const layer = Layer.mergeAll(DispatchVoiceAction.layer, ApplyGatewaySettings.layer, ReadPasteboard.layer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(session.layer, audio.layer, hotkey.layer, settings.layer, pasteboard.layer, gateway.layer)
      ),
      Layer.provideMerge(Layer.merge(TestHost.layer(), TestDevice.layer("ios")))
    )
    return { session, audio, hotkey, settings, pasteboard, gateway, layer }
  })

/** Runs `body` as if on the Mac: the device reports `macos`. */
const onMac = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const device = yield* Native.Device
    return yield* body.pipe(Effect.provideService(Native.Device, { ...device, os: "macos" }))
  })

const find = (node: TestHost.TestNode, testID: string): TestHost.TestElement | undefined => {
  if (node._tag === "Text") return undefined
  if (node.props.testID === testID) return node
  for (const child of node.children) {
    const hit = find(child, testID)
    if (hit !== undefined) return hit
  }
  return undefined
}

const testIDs = (node: TestHost.TestNode): ReadonlyArray<string> =>
  node._tag === "Text"
    ? []
    : [...(typeof node.props.testID === "string" ? [node.props.testID] : []), ...node.children.flatMap(testIDs)]

const orb = (play: { readonly root: { readonly container: TestHost.TestNode } }) =>
  find(play.root.container, "living-tangle")!.props

const MAIN_SCREEN_IDS = new Set([
  "app-root-ios",
  "app-root-mac",
  "mute-surface",
  "phase-raw",
  "living-tangle",
  "line",
  "speaker-name",
  "live-caption",
  "status-line",
  "status-detail",
  "gesture-hint",
  "agent-roster",
  "roster-more"
])

const isMainScreenId = (id: string) =>
  MAIN_SCREEN_IDS.has(id) || id.startsWith("roster-agent-") || id.startsWith("roster-name-")

describe("Home: one light, one line", () => {
  it.effect("plain listening is the orb and the roster, with a hint that fades after a few seconds", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv(snapshotWith({}))
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        yield* play.expect(Locator.testId("app-root-ios")).toExist()
        yield* play.expect(Locator.testId("phase-raw")).toHaveText("Listening")
        expect(orb(play)).toMatchObject({ phase: "idle", colorHex: Nocturne.colors.pearl, waiting: false })
        yield* play.expect(Locator.testId("agent-roster")).toExist()
        yield* play.expect(Locator.testId("roster-name-george")).toHaveText("George")
        yield* play.expect(Locator.testId("live-caption")).toBeAbsent()
        yield* play.expect(Locator.testId("speaker-name")).toBeAbsent()
        yield* play.expect(Locator.testId("gesture-hint")).toHaveText(
          "Say “Nova” to talk · Tap to mute · Hold for settings · Swipe up for history"
        )
        // Nothing from the old chrome, and nothing but the orb, the line and the roster.
        const ids = testIDs(play.root.container)
        expect(ids.filter((id) => !isMainScreenId(id))).toEqual([])
        expect(find(play.root.container, "mute-surface")!.props).toMatchObject({
          role: "button",
          accessibilityLabel: "Listening. Tap to mute."
        })

        yield* TestClock.adjust("5 seconds")
        yield* TestHost.settle
        yield* play.expect(Locator.testId("gesture-hint")).toExist()
        yield* TestClock.adjust("1 second")
        yield* TestHost.settle
        yield* play.expect(Locator.testId("gesture-hint")).toBeAbsent()
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("a tap toggles mute; muted shows a grey orb and the word Muted", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv(snapshotWith({}))
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        yield* play.fire(Locator.testId("mute-surface"), "press")
        expect(yield* env.session.sentTags).toEqual(["ToggledMute"])

        yield* env.session.set({ phase: "Muted", muted: true, presence: "muted", caption: "Muted" })
        yield* play.expect(Locator.testId("phase-raw")).toHaveText("Muted")
        expect(orb(play)).toMatchObject({ phase: "offline", colorHex: Nocturne.colors.offline })
        yield* play.expect(Locator.testId("status-line")).toHaveText("Muted")
        yield* play.expect(Locator.testId("status-detail")).toBeAbsent()
        yield* play.expect(Locator.testId("live-caption")).toBeAbsent()
        // A line passing by while muted shows under the word.
        yield* env.session.set({ caption: "George finished." })
        yield* play.expect(Locator.testId("status-line")).toHaveText("Muted")
        yield* play.expect(Locator.testId("status-detail")).toHaveText("George finished.")
        yield* env.session.set({ caption: "Muted" })
        expect(find(play.root.container, "mute-surface")!.props.accessibilityLabel).toBe(
          "Muted. Tap to start listening."
        )

        yield* play.fire(Locator.testId("mute-surface"), "press")
        expect(yield* env.session.sentTags).toEqual(["ToggledMute", "ToggledMute"])
        yield* env.session.set({ phase: "Listening", muted: false, presence: "live", caption: "" })
        yield* TestClock.adjust("1 second")
        yield* TestHost.settle
        yield* play.expect(Locator.testId("status-line")).toBeAbsent()
        expect(orb(play)).toMatchObject({ phase: "idle" })
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("quiet and a lost microphone say so in words, with the same calm grey orb as Muted", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv(snapshotWith({}))
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        yield* env.session.set({ phase: "Muted", muted: false, presence: "muted", caption: "Quiet. Say “Nova”." })
        yield* play.expect(Locator.testId("status-line")).toHaveText("Quiet. Say “Nova”.")
        yield* play.expect(Locator.testId("status-detail")).toBeAbsent()
        expect(orb(play)).toMatchObject({ phase: "offline", colorHex: Nocturne.colors.offline })
        expect(find(play.root.container, "mute-surface")!.props.accessibilityLabel).toBe("Quiet. Tap to wake.")
        // A tap while quiet is still the one event: the session wakes rather than mutes.
        yield* play.fire(Locator.testId("mute-surface"), "press")
        expect(yield* env.session.sentTags).toEqual(["ToggledMute"])

        yield* env.session.set({ presence: "live", caption: "Reconnecting the microphone…" })
        yield* play.expect(Locator.testId("status-line")).toHaveText("Reconnecting the microphone…")
        expect(orb(play)).toMatchObject({ phase: "offline" })
        expect(find(play.root.container, "mute-surface")!.props.accessibilityLabel).toBe(
          "Reconnecting the microphone. Tap to try again."
        )
        yield* env.session.set({ caption: "Microphone is off in Settings" })
        yield* play.expect(Locator.testId("status-line")).toHaveText("Microphone is off in Settings")

        // The hard mute is the word Muted.
        yield* env.session.set({ muted: true, presence: "muted", caption: "Muted" })
        yield* play.expect(Locator.testId("status-line")).toHaveText("Muted")
        expect(find(play.root.container, "mute-surface")!.props.accessibilityLabel).toBe(
          "Muted. Tap to start listening."
        )
        // Nothing on screen offers a way back but the tap: no new controls.
        const ids = testIDs(play.root.container)
        expect(ids.filter((id) => !isMainScreenId(id))).toEqual([])
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("by voice, the transcript opens and closes, and the settings sheet closes", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv(snapshotWith({}))
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle
        const view = (v: "transcript" | "main") =>
          Effect.gen(function*() {
            yield* env.gateway.emitEvent({ _tag: "ViewRequested", view: v })
            yield* TestClock.adjust("1 millis")
            yield* TestHost.settle
          })

        yield* view("transcript")
        yield* play.expect(Locator.testId("transcript-sheet")).toExist()
        yield* view("transcript")
        yield* play.expect(Locator.testId("transcript-sheet")).toExist()
        yield* view("main")
        yield* play.expect(Locator.testId("transcript-sheet")).toBeAbsent()
        yield* view("main")
        yield* play.expect(Locator.testId("transcript-sheet")).toBeAbsent()
        yield* play.expect(Locator.testId("mute-surface")).toExist()

        // Settings open: "hide it" goes back to the orb; "show me" swaps it for the transcript.
        yield* play.fire(Locator.testId("mute-surface"), "longPress")
        yield* play.expect(Locator.testId("settings-screen")).toExist()
        yield* view("main")
        yield* play.expect(Locator.testId("settings-screen")).toBeAbsent()
        yield* play.fire(Locator.testId("mute-surface"), "longPress")
        yield* view("transcript")
        yield* play.expect(Locator.testId("settings-screen")).toBeAbsent()
        yield* play.expect(Locator.testId("transcript-sheet")).toExist()
        expect(yield* env.session.sentTags).toEqual([])
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("the first-run screen stays put when a view is asked for", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv(snapshotWith({ agents: [] }), { mode: "unconfigured" })
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle
        yield* env.gateway.emitEvent({ _tag: "ViewRequested", view: "transcript" })
        yield* env.gateway.emitEvent({ _tag: "ViewRequested", view: "main" })
        yield* TestClock.adjust("1 millis")
        yield* TestHost.settle
        yield* play.expect(Locator.testId("settings-first-run")).toExist()
        yield* play.expect(Locator.testId("transcript-sheet")).toBeAbsent()
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("the line follows who speaks, and the orb follows the level only while heard or speaking", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv(snapshotWith({}))
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        yield* env.session.set({ phase: "Hearing", caption: "Nova, how is everyone doing?" })
        expect(orb(play)).toMatchObject({ phase: "hearing", colorHex: Nocturne.colors.hearing })
        yield* play.expect(Locator.testId("live-caption")).toHaveText("Nova, how is everyone doing?")
        yield* play.expect(Locator.testId("speaker-name")).toBeAbsent()
        yield* env.audio.emitLevel(0.6)
        yield* TestClock.adjust("1 millis")
        yield* TestHost.settle
        expect(orb(play).level).toBe(0.6)

        yield* env.session.set({ phase: "Thinking", caption: "Nova, how is everyone doing?" })
        expect(orb(play)).toMatchObject({ phase: "thinking", level: 0 })
        yield* play.expect(Locator.testId("speaker-name")).toHaveText("Nova")

        yield* env.session.set({
          phase: "AgentSpeaking",
          activeSpeaker: agentSpeaker(GEORGE),
          caption: "George here. Tests pass and the PR is up."
        })
        expect(orb(play)).toMatchObject({ phase: "agentspeaking", colorHex: GEORGE.persona.colorHex })
        yield* play.expect(Locator.testId("speaker-name")).toHaveText("George")
        yield* play.expect(Locator.testId("live-caption")).toHaveText("George here. Tests pass and the PR is up.")

        // Back to listening with nothing said: the line fades out, then goes.
        yield* env.session.set({ phase: "Listening", activeSpeaker: INITIAL_SNAPSHOT.activeSpeaker, caption: "" })
        yield* TestClock.adjust("1 second")
        yield* TestHost.settle
        yield* play.expect(Locator.testId("live-caption")).toBeAbsent()
        expect(orb(play)).toMatchObject({ phase: "idle", level: 0 })
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("holding anywhere opens pairing, live, muted or offline", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv(snapshotWith({}))
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle
        const holdOpensSettings = Effect.gen(function*() {
          yield* play.fire(Locator.testId("mute-surface"), "longPress")
          yield* play.expect(Locator.testId("settings-screen")).toExist()
          yield* play.expect(Locator.testId("gateway-status-label-personal")).toHaveText("Connected")
          yield* play.fire(Locator.testId("settings-close"), "press")
          yield* play.expect(Locator.testId("settings-screen")).toBeAbsent()
        })

        yield* holdOpensSettings
        yield* env.session.set({ phase: "Muted", muted: true, presence: "muted" })
        yield* holdOpensSettings
        yield* env.session.set({ phase: "Offline", muted: false, connected: false })
        yield* holdOpensSettings
        // A hold never mutes.
        expect(yield* env.session.sentTags).toEqual([])
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("the roster puts needs-you first in amber, then speaking, working, the rest, and caps the row", () =>
    Effect.gen(function*() {
      const ids = ["heart", "michael", "puck", "bella", "emma", "fenrir", "alice", "george"]
      const extra = ["heart", "michael"].map((id) => new Agent({ ...agent(id, "idle"), id: AgentId.make(`agent-${id}-2`) }))
      const agents = [
        ...ids.map((id) =>
          id === "emma" ? agent(id, "waiting", { pending: true }) : id === "michael" ? agent(id, "working") : agent(id, "idle")
        ),
        ...extra
      ]
      const emma = agents.find((a) => a.persona.id === "emma")!
      const fenrir = agents.find((a) => a.persona.id === "fenrir")!
      const env = yield* makeEnv(snapshotWith({ agents, needsYouAgentId: emma.id }))
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        const order = () =>
          find(play.root.container, "agent-roster")!.children
            .flatMap((c) => c._tag === "Element" && typeof c.props.testID === "string" ? [c.props.testID] : [])
        expect(order()).toEqual([
          "roster-agent-emma",
          "roster-agent-michael",
          "roster-agent-heart",
          "roster-agent-puck",
          "roster-agent-bella",
          "roster-agent-fenrir",
          "roster-agent-alice",
          "roster-more"
        ])
        yield* play.expect(Locator.testId("roster-more")).toHaveText("+3")
        expect(find(play.root.container, "roster-name-emma")!.props.color).toBe(Nocturne.colors.amber)
        expect(find(play.root.container, "roster-name-michael")!.props.color).toBe("rgba(236, 234, 230, 0.7)")
        expect(find(play.root.container, "roster-name-puck")!.props.color).toBe("rgba(236, 234, 230, 0.45)")
        // Someone needs you and nothing is said: the resting orb is amber with a heartbeat.
        expect(orb(play)).toMatchObject({ phase: "idle", colorHex: Nocturne.colors.amber, waiting: true })

        // Fenrir speaking moves up behind the one who needs you; the orb takes his colour.
        yield* env.session.set({ phase: "AgentSpeaking", activeSpeaker: agentSpeaker(fenrir), caption: "Fenrir here." })
        expect(order().slice(0, 3)).toEqual(["roster-agent-emma", "roster-agent-fenrir", "roster-agent-michael"])
        expect(find(play.root.container, "roster-name-fenrir")!.props.color).toBe(Nocturne.colors.ink)
        expect(orb(play)).toMatchObject({ phase: "agentspeaking", colorHex: fenrir.persona.colorHex, waiting: false })
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("offline says Not connected with the failure reason", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv(snapshotWith({ phase: "Offline", connected: false, caption: "Connecting…" }), {
        ...liveSettings,
        status: { personal: { _tag: "Failed", reason: "Connection dropped", attempt: 2 }, work: { _tag: "NotSet" } }
      })
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle
        expect(orb(play)).toMatchObject({ phase: "offline" })
        yield* play.expect(Locator.testId("status-line")).toHaveText("Not connected")
        yield* play.expect(Locator.testId("status-detail")).toHaveText("Gateway: Connection dropped. Retrying…")
        yield* play.expect(Locator.testId("live-caption")).toBeAbsent()
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("first run opens pairing with no way out but saving or the demo", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv(snapshotWith({ agents: [] }), { mode: "unconfigured" })
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle
        yield* play.expect(Locator.testId("settings-screen")).toExist()
        yield* play.expect(Locator.testId("settings-first-run")).toExist()
        yield* play.expect(Locator.testId("settings-close")).toBeAbsent()
        yield* play.expect(Locator.testId("gesture-hint")).toBeAbsent()
        yield* play.fire(Locator.testId("settings-demo"), "press")
        expect(yield* env.settings.actions).toEqual(["useDemo"])
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("a swipe up from the lower half opens the transcript, with attachments behind a toggle", () =>
    Effect.gen(function*() {
      const transcript = [
        new TranscriptItem({
          id: "tx-1",
          speaker: "you",
          agentId: null,
          agentName: "You",
          threadTitle: "",
          environment: null,
          colorHex: Nocturne.colors.you,
          text: "George, how are the tests?",
          canExpandMore: false,
          attachments: [],
          timestampMs: 1
        }),
        new TranscriptItem({
          id: "tx-2",
          speaker: "agent",
          agentId: GEORGE.id,
          agentName: "George",
          threadTitle: GEORGE.title,
          environment: "work",
          colorHex: GEORGE.persona.colorHex,
          text: "They pass. The details are in your transcript.",
          canExpandMore: false,
          attachments: [new NotSpokenAttachment({ kind: "diff", label: "auth.ts", body: "+ signed tokens" })],
          timestampMs: 2
        })
      ]
      const env = yield* makeEnv(snapshotWith({ transcript }))
      yield* Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        // A swipe up from the upper half does nothing.
        yield* play.fire(Locator.testId("mute-surface"), "panEnd", gesture({ y0: 200, dy: -140 }))
        yield* play.expectIgnored()
        yield* play.expect(Locator.testId("transcript-sheet")).toBeAbsent()

        yield* play.fire(Locator.testId("mute-surface"), "panEnd", gesture({ y0: 700, dy: -140 }))
        yield* play.expect(Locator.testId("transcript-sheet")).toExist()
        yield* play.expect(Locator.testId("transcript-line-tx-2")).toExist()
        const toggle = Locator.testId("attachment-toggle-tx-2-att-0")
        const body = Locator.testId("attachment-body-tx-2-att-0")
        yield* play.expect(toggle).toHaveText("Show diff · auth.ts")
        yield* play.expect(body).toBeAbsent()
        yield* play.fire(toggle, "press")
        yield* play.expect(body).toHaveText("+ signed tokens")

        // A swipe down on its top edge closes it.
        yield* play.fire(Locator.testId("transcript-header"), "panEnd", gesture({ y0: 60, dy: 120 }))
        yield* play.expect(Locator.testId("transcript-sheet")).toBeAbsent()
        expect(yield* env.session.sentTags).toEqual([])
      }).pipe(Effect.provide(env.layer))
    }))

  it.effect("the Mac renders the same layout and opens sheets from the menu bar", () =>
    Effect.gen(function*() {
      const env = yield* makeEnv(snapshotWith({}))
      yield* onMac(Effect.gen(function*() {
        const play = yield* Play.make(Home, {})
        yield* TestHost.settle

        yield* play.expect(Locator.testId("app-root-mac")).toExist()
        yield* play.expect(Locator.testId("app-root-ios")).toBeAbsent()
        yield* play.expect(Locator.testId("gesture-hint")).toHaveText("Say “Nova” to talk · Click to mute · Hold for settings")
        const ids = testIDs(play.root.container)
        expect(ids.filter((id) => !isMainScreenId(id))).toEqual([])
        expect(ids).toEqual(expect.arrayContaining(["mute-surface", "living-tangle", "agent-roster"]))

        yield* play.fire(Locator.testId("mute-surface"), "press")
        expect(yield* env.session.sentTags).toEqual(["ToggledMute"])

        yield* env.hotkey.emit({ _tag: "OpenSettings" })
        yield* TestClock.adjust("1 millis")
        yield* TestHost.settle
        yield* play.expect(Locator.testId("settings-screen")).toExist()
        yield* play.fire(Locator.testId("settings-close"), "press")

        yield* env.hotkey.emit({ _tag: "OpenTranscript" } as unknown as HotkeyEvent)
        yield* TestClock.adjust("1 millis")
        yield* TestHost.settle
        yield* play.expect(Locator.testId("transcript-sheet")).toExist()
        yield* play.fire(Locator.testId("transcript-close"), "press")
        yield* play.expect(Locator.testId("transcript-sheet")).toBeAbsent()
      })).pipe(Effect.provide(env.layer))
    }))
})

const gesture = (g: { readonly y0: number; readonly dy: number }) => ({
  x0: 200,
  y0: g.y0,
  moveX: 200,
  moveY: g.y0 + g.dy,
  dx: 0,
  dy: g.dy,
  vx: 0,
  vy: 0,
  numberActiveTouches: 0
})

