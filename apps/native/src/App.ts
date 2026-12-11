// Keep exports component-only / command-only so Fast Refresh preserves state.
import { AppState, Dimensions, Pressable, SafeArea, SFSymbol } from "@effect/ui-native/kit"
import * as Native from "@effect/ui-native/Native"
import {
  ActionReceipt,
  Agent,
  AgentId,
  HOST_MOVEMENT,
  HOST_PERSONA,
  MovementSignature,
  TranscriptItem,
  VoicePhase
} from "@swa/protocol"
import { Effect, Schema, Stream } from "effect"
import { Command, Subscription, UiSchema } from "effect/ui"
import { ActionReceiptBar } from "./components/ActionReceipt.ts"
import { AgentCapsule, AgentSwitcherPopover } from "./components/AgentCapsule.ts"
import { ControlDock } from "./components/ControlDock.ts"
import { GatewaySettingsPanel, SettingsButton } from "./components/GatewaySettingsPanel.ts"
import { LivingTangle } from "./components/LivingTangle.ts"
import { MacSidebar } from "./components/MacSidebar.ts"
import { TranscriptPanel } from "./components/TranscriptPanel.ts"
import { WaitingBanner } from "./components/WaitingBanner.ts"
import { needsYou } from "./machine/Attention.ts"
import { VoiceEvent, VoiceSession } from "./machine/VoiceMachine.ts"
import { AudioBridge } from "./services/AudioBridge.ts"
import { GatewaySettings, GatewaySettingsState, INITIAL_SETTINGS_STATE } from "./services/GatewaySettings.ts"
import { Pasteboard } from "./services/GatewaySettingsStore.ts"
import { GlobalHotkeyService } from "./services/GlobalHotkeyService.ts"
import { validateDrafts } from "./settings/gatewayUrl.ts"
import { envTheme, Nocturne, phaseLabel } from "./theme/Nocturne.ts"

const SpeakerEnvironment = Schema.Literals(["personal", "work", "both", "offline"])

const ActiveSpeakerSchema = Schema.Struct({
  kind: Schema.Literals(["host", "agent", "you", "offline"]),
  agentId: Schema.NullOr(AgentId),
  name: Schema.String,
  threadTitle: Schema.String,
  environment: SpeakerEnvironment,
  colorHex: Schema.String,
  accentHex: Schema.String,
  movement: MovementSignature
})

const SnapshotSchema = Schema.Struct({
  phase: VoicePhase,
  focusedAgentId: Schema.NullOr(AgentId),
  agents: Schema.Array(Agent),
  transcript: Schema.Array(TranscriptItem),
  activeReceipt: Schema.NullOr(ActionReceipt),
  activeSpeaker: ActiveSpeakerSchema,
  caption: Schema.String,
  canExpandMore: Schema.Boolean,
  waitingBannerAgentId: Schema.NullOr(AgentId),
  bargeInCount: Schema.Number,
  handsFree: Schema.Boolean,
  connected: Schema.Boolean
})

const Env = Schema.Literals(["personal", "work"])

const VoiceActionSchema = Schema.Union([
  Schema.TaggedStruct("PressedTalk", {}),
  Schema.TaggedStruct("ReleasedTalk", {}),
  Schema.TaggedStruct("ToggledHandsFree", {}),
  Schema.TaggedStruct("FocusedAgent", { agentId: Schema.NullOr(AgentId) }),
  Schema.TaggedStruct("RequestedMore", { agentId: Schema.NullOr(AgentId) }),
  Schema.TaggedStruct("TappedWaitingBanner", { agentId: AgentId }),
  Schema.TaggedStruct("RespondedPending", {
    agentId: AgentId,
    decision: Schema.Literals(["accept", "decline"]),
    answer: Schema.NullOr(Schema.String)
  }),
  Schema.TaggedStruct("ChangedForeground", { active: Schema.Boolean })
])

const Message = UiSchema.TaggedEnum({
  PressedTalk: {},
  ReleasedTalk: {},
  ToggledHandsFree: {},
  SelectedAgent: { agentId: Schema.NullOr(AgentId) },
  RequestedMore: {},
  TappedWaitingBanner: { agentId: AgentId },
  RespondedPending: {
    agentId: AgentId,
    decision: Schema.Literals(["accept", "decline"]),
    answer: Schema.NullOr(Schema.String)
  },
  ToggledAgentsMenu: {},
  ClosedAgentsMenu: {},
  ToggledTranscript: {},
  ClosedTranscript: {},
  ToggledAttachment: { key: Schema.String },
  SyncedSnapshot: { snapshot: SnapshotSchema },
  MeasuredLevel: { level: Schema.Number },
  ChangedAppState: { state: Schema.String },
  ResizedWindow: { width: Schema.Number, height: Schema.Number },
  OpenedSettings: {},
  ClosedSettings: {},
  SyncedSettings: { settings: GatewaySettingsState },
  EditedDraft: { env: Env, value: Schema.String },
  StartedEditingDraft: { env: Env },
  FinishedEditingDraft: {},
  PressedPaste: { env: Env },
  PastedDraft: { env: Env, text: Schema.NullOr(Schema.String), error: Schema.NullOr(Schema.String) },
  ClearedDraft: { env: Env },
  PressedSaveSettings: {},
  PressedUseDemo: {},
  PressedClearSettings: {}
})

const SettingsActionSchema = Schema.Union([
  Schema.TaggedStruct("Save", { personalUrl: Schema.NullOr(Schema.String), workUrl: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct("UseDemo", {}),
  Schema.TaggedStruct("Clear", {})
])

/** Saves, clears or switches gateways through `GatewaySettings`; the result arrives as settings state. */
export class ApplyGatewaySettings extends Command.Service<ApplyGatewaySettings>()(
  "swa/ApplyGatewaySettings",
  {
    args: { action: SettingsActionSchema }
  }
) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const settings = yield* GatewaySettings
      return ({ action }) => {
        switch (action._tag) {
          case "Save":
            return settings.save({ personalUrl: action.personalUrl, workUrl: action.workUrl })
          case "UseDemo":
            return settings.useDemo
          case "Clear":
            return settings.clear
        }
      }
    })
  )
}

/** Reads the clipboard for a gateway field's Paste button. */
export class ReadPasteboard extends Command.Service<ReadPasteboard>()(
  "swa/ReadPasteboard",
  {
    args: { env: Env },
    success: Message
  }
) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const pasteboard = yield* Pasteboard
      return ({ env }) =>
        pasteboard.readText.pipe(
          Effect.match({
            onSuccess: (text) => Message.PastedDraft({ env, text, error: null }),
            onFailure: (error) => Message.PastedDraft({ env, text: null, error: error.message })
          })
        )
    })
  )
}

export class DispatchVoiceAction extends Command.Service<DispatchVoiceAction>()(
  "swa/DispatchVoiceAction",
  {
    args: { action: VoiceActionSchema }
  }
) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const session = yield* VoiceSession
      return ({ action }) => {
        switch (action._tag) {
          case "PressedTalk":
            return session.send(VoiceEvent.PressedTalk)
          case "ReleasedTalk":
            return session.send(VoiceEvent.ReleasedTalk)
          case "ToggledHandsFree":
            return session.send(VoiceEvent.ToggledHandsFree)
          case "FocusedAgent":
            return session.send(VoiceEvent.FocusedAgent({ agentId: action.agentId }))
          case "RequestedMore":
            return session.send(VoiceEvent.RequestedMore({ agentId: action.agentId }))
          case "TappedWaitingBanner":
            return session.send(VoiceEvent.TappedWaitingBanner({ agentId: action.agentId }))
          case "RespondedPending":
            return session.send(VoiceEvent.RespondedPending({
              agentId: action.agentId,
              decision: action.decision,
              answer: action.answer
            }))
          case "ChangedForeground":
            return session.send(VoiceEvent.ForegroundChanged({ active: action.active }))
        }
      }
    })
  )
}

const HomeModel = Schema.Struct({
  phase: VoicePhase,
  focusedAgentId: Schema.NullOr(AgentId),
  agents: Schema.Array(Agent),
  transcript: Schema.Array(TranscriptItem),
  activeReceipt: Schema.NullOr(ActionReceipt),
  activeSpeaker: ActiveSpeakerSchema,
  caption: Schema.String,
  canExpandMore: Schema.Boolean,
  waitingBannerAgentId: Schema.NullOr(AgentId),
  bargeInCount: Schema.Number,
  handsFree: Schema.Boolean,
  connected: Schema.Boolean,
  level: Schema.Number,
  appState: Schema.String,
  windowWidth: Schema.Number,
  windowHeight: Schema.Number,
  agentsMenuOpen: Schema.Boolean,
  transcriptOpen: Schema.Boolean,
  expandedAttachments: Schema.Array(Schema.String),
  settings: GatewaySettingsState,
  settingsOpen: Schema.Boolean,
  draftPersonal: Schema.String,
  draftWork: Schema.String,
  editingEnv: Schema.NullOr(Env),
  settingsNotice: Schema.NullOr(Schema.String)
})

type HomeModel = typeof HomeModel.Type

const settingsVisible = (model: HomeModel) => model.settingsOpen || model.settings.mode === "unconfigured"

/** The offline banner's line: connecting, a failure reason, or plain unreachable. */
const offlineMessage = (settings: GatewaySettingsState): string => {
  const failed = (["personal", "work"] as const).find((env) => settings.status[env]._tag === "Failed")
  if (failed !== undefined) {
    const state = settings.status[failed]
    const reason = state._tag === "Failed" ? state.reason : ""
    return `${envTheme(failed).label} gateway: ${reason}. Retrying…`
  }
  if (settings.status.personal._tag === "Connecting" || settings.status.work._tag === "Connecting") {
    return "Connecting to your gateway…"
  }
  return "Offline. Gateway unreachable. Retrying…"
}

const renderEnvBadge = <Msg>(
  h: Native.H<Msg>,
  env: typeof SpeakerEnvironment.Type
) => {
  if (env === "personal" || env === "work") {
    const theme = envTheme(env)
    return h.view
      .prop("testID", `speaker-env-${env}`)
      .style({
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: theme.tagRadius,
        borderWidth: 1,
        borderColor: theme.line,
        backgroundColor: theme.bg
      })
      .children(
        h.text
          .style({
            color: theme.color,
            fontSize: 10,
            fontWeight: "700",
            letterSpacing: 0.8,
            textTransform: "uppercase"
          })
          .children(theme.label)
      )
  }
  return null
}

const renderMacTitlebar = <Msg>(
  h: Native.H<Msg>,
  env: typeof SpeakerEnvironment.Type,
  settings: { readonly onOpen: Msg; readonly attention: boolean }
) => {
  const label =
    env === "personal"
      ? "Personal"
      : env === "work"
      ? "Work"
      : env === "offline"
      ? "Offline"
      : "Personal + Work"
  const pillStyle =
    env === "work"
      ? {
        backgroundColor: Nocturne.colors.workBg,
        borderColor: Nocturne.colors.workLine
      }
      : env === "personal"
      ? {
        backgroundColor: Nocturne.colors.personalBg,
        borderColor: Nocturne.colors.personalLine
      }
      : {
        backgroundColor: Nocturne.colors.glass,
        borderColor: Nocturne.colors.hair
      }

  return h.view
    .prop("testID", "mac-titlebar")
    .style({
      height: 40,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      paddingHorizontal: 16,
      backgroundColor: Nocturne.colors.titlebar,
      borderBottomWidth: 1,
      borderBottomColor: Nocturne.colors.hair
    })
    .children(
      h.text
        .style({
          color: Nocturne.colors.ink2,
          fontSize: 12.5,
          fontWeight: "600"
        })
        .children("SpeakWithAgents"),
      h.view
        .style({ flexDirection: "row", alignItems: "center", gap: 8 })
        .children(
      h.view
        .prop("testID", "mac-env-pill")
        .style({
          flexDirection: "row",
          alignItems: "center",
          gap: 7,
          height: 26,
          paddingHorizontal: 10,
          borderRadius: Nocturne.radii.pill,
          borderWidth: 1,
          ...pillStyle
        })
        .children(
          h.view.style({
            width: 7,
            height: 7,
            borderRadius: env === "work" ? 2 : 999,
            backgroundColor:
              env === "work"
                ? Nocturne.colors.work
                : env === "personal"
                ? Nocturne.colors.personal
                : env === "offline"
                ? Nocturne.colors.offline
                : Nocturne.colors.host
          }),
          h.text
            .style({
              color: Nocturne.colors.ink,
              fontSize: 11.5,
              fontWeight: "500"
            })
            .children(label)
        ),
          SettingsButton(h, { onPress: settings.onOpen, isMac: true, attention: settings.attention })
        )
    )
}

const renderOfflineBanner = <Msg>(h: Native.H<Msg>, isMac: boolean, text: string, onPress: Msg) =>
  Pressable(h, { onPress, props: { pressedStyle: { opacity: 0.85 } } })
    .prop("testID", "offline-banner")
    .prop("role", "button")
    .prop("accessibilityLabel", `${text} Tap for gateway settings.`)
    .style({
      position: "absolute",
      top: isMac ? 14 : 10,
      right: 14,
      left: isMac ? undefined : 14,
      width: isMac ? 336 : undefined,
      zIndex: 25,
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      paddingHorizontal: 14,
      paddingVertical: 11,
      borderRadius: 18,
      backgroundColor: Nocturne.colors.offlineBg,
      borderWidth: 1,
      borderColor: Nocturne.colors.offlineLine
    })
    .children(
      SFSymbol(h, {
        props: { name: "wifi.slash", size: 15, tint: Nocturne.colors.offlineText },
        fallback: h.text.style({ color: Nocturne.colors.offlineText, fontSize: 13 }).children("!")
      }),
      h.text
        .style({
          color: Nocturne.colors.offlineText,
          fontSize: 12.5,
          flexShrink: 1
        })
        .prop("testID", "offline-banner-text")
        .children(text)
    )

export const Home = Native.component({
  name: "Home",
  props: Schema.Struct({}),
  model: HomeModel,
  message: Message
}).make({
  init: () => ({
    phase: "Idle" as const,
    focusedAgentId: null,
    agents: [],
    transcript: [],
    activeReceipt: null,
    activeSpeaker: {
      kind: "host" as const,
      agentId: null,
      name: HOST_PERSONA.name,
      threadTitle: "Routes you to the right agent",
      environment: "both" as const,
      colorHex: HOST_PERSONA.colorHex,
      accentHex: HOST_PERSONA.accentHex,
      movement: HOST_MOVEMENT
    },
    caption: "Hold to talk. The host routes it.",
    canExpandMore: false,
    waitingBannerAgentId: null,
    bargeInCount: 0,
    handsFree: false,
    connected: true,
    level: 0,
    appState: "active",
    windowWidth: 390,
    windowHeight: 844,
    agentsMenuOpen: false,
    transcriptOpen: false,
    expandedAttachments: [],
    settings: INITIAL_SETTINGS_STATE,
    settingsOpen: false,
    draftPersonal: "",
    draftWork: "",
    editingEnv: null,
    settingsNotice: null
  }),
  update: {
    PressedTalk: ($) =>
      $.run(DispatchVoiceAction.make({ action: { _tag: "PressedTalk" } })),
    ReleasedTalk: ($) =>
      $.run(DispatchVoiceAction.make({ action: { _tag: "ReleasedTalk" } })),
    ToggledHandsFree: ($) =>
      $.run(DispatchVoiceAction.make({ action: { _tag: "ToggledHandsFree" } })),
    SelectedAgent: ($, { agentId }) =>
      $.evolve({ agentsMenuOpen: false }).run(
        DispatchVoiceAction.make({ action: { _tag: "FocusedAgent", agentId } })
      ),
    RequestedMore: ($) =>
      $.run(
        DispatchVoiceAction.make({
          action: {
            _tag: "RequestedMore",
            agentId: $.model.activeSpeaker.agentId ?? $.model.focusedAgentId
          }
        })
      ),
    TappedWaitingBanner: ($, { agentId }) =>
      $.run(
        DispatchVoiceAction.make({
          action: { _tag: "TappedWaitingBanner", agentId }
        })
      ),
    RespondedPending: ($, { agentId, decision, answer }) =>
      $.run(
        DispatchVoiceAction.make({
          action: { _tag: "RespondedPending", agentId, decision, answer }
        })
      ),
    ToggledAgentsMenu: ($) => $.evolve({ agentsMenuOpen: (v) => !v }),
    ClosedAgentsMenu: ($) => $.evolve({ agentsMenuOpen: false }),
    ToggledTranscript: ($) => $.evolve({ transcriptOpen: (v) => !v }),
    ClosedTranscript: ($) => $.evolve({ transcriptOpen: false }),
    ToggledAttachment: ($, { key }) =>
      $.evolve({
        expandedAttachments: (list) =>
          list.includes(key) ? list.filter((k) => k !== key) : [...list, key]
      }),
    SyncedSnapshot: ($, { snapshot }) =>
      $.evolve({
        phase: snapshot.phase,
        focusedAgentId: snapshot.focusedAgentId,
        agents: snapshot.agents,
        transcript: snapshot.transcript,
        activeReceipt: snapshot.activeReceipt,
        activeSpeaker: snapshot.activeSpeaker,
        caption: snapshot.caption,
        canExpandMore: snapshot.canExpandMore,
        waitingBannerAgentId: snapshot.waitingBannerAgentId,
        bargeInCount: snapshot.bargeInCount,
        handsFree: snapshot.handsFree,
        connected: snapshot.connected
      }),
    MeasuredLevel: ($, { level }) => $.evolve({ level }),
    // Only "background" leaves the foreground: macOS reports "inactive" while
    // another app is in front, where the global hotkey still talks.
    ChangedAppState: ($, { state }) =>
      state === "background" && $.model.appState !== "background"
        ? $.evolve({ appState: state }).run(
          DispatchVoiceAction.make({ action: { _tag: "ChangedForeground", active: false } })
        )
        : state === "active" && $.model.appState === "background"
        ? $.evolve({ appState: state }).run(
          DispatchVoiceAction.make({ action: { _tag: "ChangedForeground", active: true } })
        )
        : $.evolve({ appState: state }),
    ResizedWindow: ($, { height, width }) =>
      $.evolve({
        windowWidth: width > 0 ? width : $.model.windowWidth,
        windowHeight: height > 0 ? height : $.model.windowHeight
      }),
    OpenedSettings: ($) =>
      $.evolve({
        settingsOpen: true,
        agentsMenuOpen: false,
        draftPersonal: $.model.settings.personalUrl ?? "",
        draftWork: $.model.settings.workUrl ?? "",
        editingEnv: null,
        settingsNotice: null
      }),
    ClosedSettings: ($) => $.evolve({ settingsOpen: false, editingEnv: null, settingsNotice: null }),
    SyncedSettings: ($, { settings }) => {
      // Saved URLs arriving at launch fill the drafts the screen will show.
      const loaded = $.model.settings.mode === "loading" && settings.mode !== "loading"
      return $.evolve({
        settings,
        draftPersonal: loaded ? settings.personalUrl ?? "" : $.model.draftPersonal,
        draftWork: loaded ? settings.workUrl ?? "" : $.model.draftWork
      })
    },
    EditedDraft: ($, { env, value }) =>
      $.evolve(env === "personal" ? { draftPersonal: value, settingsNotice: null } : { draftWork: value, settingsNotice: null }),
    StartedEditingDraft: ($, { env }) => $.evolve({ editingEnv: env }),
    FinishedEditingDraft: ($) => $.evolve({ editingEnv: null }),
    PressedPaste: ($, { env }) => $.run(ReadPasteboard.make({ env })),
    PastedDraft: ($, { env, error, text }) => {
      if (text === null) {
        return $.evolve({
          settingsNotice: error === null ? "The clipboard has no text to paste." : `Couldn't read the clipboard: ${error}`
        })
      }
      const value = text.trim()
      return $.evolve(
        env === "personal"
          ? { draftPersonal: value, editingEnv: null, settingsNotice: null }
          : { draftWork: value, editingEnv: null, settingsNotice: null }
      )
    },
    ClearedDraft: ($, { env }) =>
      $.evolve(env === "personal" ? { draftPersonal: "", settingsNotice: null } : { draftWork: "", settingsNotice: null }),
    PressedSaveSettings: ($) => {
      const result = validateDrafts({ personal: $.model.draftPersonal, work: $.model.draftWork })
      if (result._tag === "Invalid") {
        return $.evolve({ settingsNotice: "Fix the URL marked in red, then save again." })
      }
      const nothingSaved = $.model.settings.personalUrl === null && $.model.settings.workUrl === null
      if (result.urls.personalUrl === null && result.urls.workUrl === null && nothingSaved) {
        return $.evolve({ settingsNotice: "Paste at least one gateway URL, or use the demo agents." })
      }
      // Stay on the screen (it may be the first-run one) to show each gateway connecting.
      return $.evolve({
        settingsOpen: true,
        editingEnv: null,
        settingsNotice: null,
        draftPersonal: result.urls.personalUrl ?? "",
        draftWork: result.urls.workUrl ?? ""
      }).run(
        ApplyGatewaySettings.make({
          action: { _tag: "Save", personalUrl: result.urls.personalUrl, workUrl: result.urls.workUrl }
        })
      )
    },
    PressedUseDemo: ($) =>
      $.evolve({ settingsOpen: false, editingEnv: null, settingsNotice: null }).run(
        ApplyGatewaySettings.make({ action: { _tag: "UseDemo" } })
      ),
    PressedClearSettings: ($) =>
      $.evolve({ draftPersonal: "", draftWork: "", editingEnv: null, settingsNotice: null }).run(
        ApplyGatewaySettings.make({ action: { _tag: "Clear" } })
      )
  },
  subscriptions: ({ model }) => [
    Subscription.make(
      "voice-snapshot",
      Stream.unwrap(Effect.map(Effect.service(VoiceSession), (session) => session.snapshots)).pipe(
        Stream.map((snapshot) => Message.SyncedSnapshot({ snapshot }))
      )
    ),
    (model.phase === "Listening" ||
      model.phase === "HostSpeaking" ||
      model.phase === "AgentSpeaking" ||
      model.phase === "HandsFree") &&
      model.appState === "active" &&
      Subscription.make(
        "audio-level",
        Stream.unwrap(Effect.map(Effect.service(AudioBridge), (audio) => audio.levels)).pipe(
          Stream.map((level) => Message.MeasuredLevel({ level }))
        )
      ),
    Subscription.make(
      "gateway-settings",
      Stream.unwrap(Effect.map(Effect.service(GatewaySettings), (settings) => settings.state)).pipe(
        Stream.map((settings) => Message.SyncedSettings({ settings }))
      )
    ),
    // The macOS menu bar's "Gateway settings…" item.
    Subscription.make(
      "menu-open-settings",
      Stream.unwrap(Effect.map(Effect.service(GlobalHotkeyService), (hotkey) => hotkey.hotkeyEvents)).pipe(
        Stream.filter((event) => event._tag === "OpenSettings"),
        Stream.map(() => Message.OpenedSettings())
      )
    ),
    AppState.onChange((state) => Message.ChangedAppState({ state })),
    Dimensions.onChange(({ window }) =>
      Message.ResizedWindow({ width: window.width, height: window.height })
    )
  ],
  view: (h, model) => {
    const isMac = model.windowWidth >= Nocturne.layout.macBreakpointWidth
    const waitingAgent =
      (model.waitingBannerAgentId
        ? model.agents.find((a) => a.id === model.waitingBannerAgentId)
        : undefined) ??
      model.agents.find(needsYou) ??
      null
    const showWaitingBanner = model.phase === "Waiting" && waitingAgent !== null
    const tangleSize = isMac ? Nocturne.layout.macTangleSize : Nocturne.layout.phoneTangleSize
    const movement = model.activeSpeaker.movement

    const stage = h.view
      .prop("testID", isMac ? "mac-stage" : "phone-stage")
      .style({
        flex: 1,
        position: "relative",
        backgroundColor: Nocturne.colors.void,
        alignItems: "center",
        justifyContent: "space-between",
        paddingTop: isMac ? 12 : 10,
        // iPhone: SafeArea already keeps the home indicator's inset; the mockup's
        // dock sits 38 pt above the screen edge, about 4 pt over that inset.
        paddingBottom: isMac ? 24 : 10,
        overflow: "hidden"
      })
      .children(
        showWaitingBanner &&
          WaitingBanner(h, {
            agent: waitingAgent,
            visible: true,
            isMac,
            onListen: (agentId) => Message.TappedWaitingBanner({ agentId }),
            onRespond: (agentId, decision, answer) => Message.RespondedPending({ agentId, decision, answer })
          }),
        model.phase === "Offline" &&
          renderOfflineBanner(h, isMac, offlineMessage(model.settings), Message.OpenedSettings()),
        !isMac &&
          SettingsButton(h, {
            onPress: Message.OpenedSettings(),
            isMac: false,
            attention: model.phase === "Offline"
          }),
        !isMac &&
          AgentCapsule(h, {
            agents: model.agents,
            focusedAgentId: model.focusedAgentId,
            activeSpeakerAgentId: model.activeSpeaker.agentId,
            phase: model.phase,
            open: model.agentsMenuOpen,
            onToggle: Message.ToggledAgentsMenu(),
            onClose: Message.ClosedAgentsMenu(),
            onFocusAgent: (agentId) => Message.SelectedAgent({ agentId })
          }),
        h.view
          .style({
            flex: 1,
            width: "100%",
            alignItems: "center",
            justifyContent: "center",
            gap: isMac ? 10 : 14,
            paddingHorizontal: isMac ? 48 : 24
          })
          .children(
            LivingTangle(h, {
              phase: model.phase,
              colorHex: model.activeSpeaker.colorHex,
              accentHex: model.activeSpeaker.accentHex,
              level: model.level,
              breathRate: movement.breathRate,
              tightness: movement.tightness,
              sparkRate: movement.sparkRate,
              twitchiness: movement.twitchiness,
              writheSpeed: movement.writheSpeed,
              waiting: model.agents.some(needsYou),
              size: tangleSize
            }),
            h.view
              .style({ alignItems: "center", gap: 4 })
              .children(
                h.view
                  .style({ flexDirection: "row", alignItems: "center", gap: 7 })
                  .children(
                    h.view.style({
                      width: 6,
                      height: 6,
                      borderRadius: 999,
                      backgroundColor: model.activeSpeaker.colorHex
                    }),
                    h.text
                      .prop("testID", "phase-label")
                      .style({
                        color: Nocturne.colors.ink2,
                        fontSize: 11,
                        fontWeight: "600",
                        letterSpacing: 1.1,
                        textTransform: "uppercase"
                      })
                      .children(phaseLabel(model.phase)),
                    h.text
                      .prop("testID", "phase-raw")
                      .style({ width: 0, height: 0, opacity: 0 })
                      .children(model.phase)
                  ),
                h.view
                  .style({ flexDirection: "row", alignItems: "center", gap: 8 })
                  .children(
                    h.text
                      .prop("testID", "speaker-name")
                      .style({
                        color: Nocturne.colors.ink,
                        fontSize: isMac ? 23 : 25,
                        fontWeight: "600"
                      })
                      .children(model.activeSpeaker.name),
                    renderEnvBadge(h, model.activeSpeaker.environment)
                  ),
                h.text
                  .prop("testID", "speaker-meta")
                  .prop("numberOfLines", 1)
                  .style({
                    color: Nocturne.colors.ink3,
                    fontSize: 13
                  })
                  .children(model.activeSpeaker.threadTitle)
              ),
            h.text
              .prop("testID", "live-caption")
              .prop("numberOfLines", 3)
              .style({
                color: "rgba(244, 244, 250, 0.92)",
                fontSize: isMac ? 15.5 : 16.5,
                lineHeight: 24,
                textAlign: "center",
                maxWidth: 480
              })
              .children(model.caption),
            ActionReceiptBar(h, {
              receipt: model.activeReceipt,
              canExpandMore: model.canExpandMore,
              onRequestMore: Message.RequestedMore()
            })
          ),
        ControlDock(h, {
          phase: model.phase,
          handsFree: model.handsFree,
          transcriptOpen: model.transcriptOpen,
          isMac,
          onPressTalkIn: Message.PressedTalk(),
          onPressTalkOut: Message.ReleasedTalk(),
          onToggleHandsFree: Message.ToggledHandsFree(),
          onToggleTranscript: Message.ToggledTranscript()
        }),
        !isMac &&
          AgentSwitcherPopover(h, {
            agents: model.agents,
            focusedAgentId: model.focusedAgentId,
            activeSpeakerAgentId: model.activeSpeaker.agentId,
            phase: model.phase,
            open: model.agentsMenuOpen,
            onToggle: Message.ToggledAgentsMenu(),
            onClose: Message.ClosedAgentsMenu(),
            onFocusAgent: (agentId) => Message.SelectedAgent({ agentId })
          }),
        TranscriptPanel(h, {
          open: model.transcriptOpen,
          isMac,
          items: model.transcript,
          expandedAttachments: model.expandedAttachments,
          onClose: Message.ClosedTranscript(),
          onToggleAttachment: (key) => Message.ToggledAttachment({ key })
        })
      )

    // The settings sheet sits over the whole window (sidebar and title row
    // included), above everything else, so its scrim dims all of it.
    const settingsSheet = settingsVisible(model) &&
      GatewaySettingsPanel(h, {
        isMac,
        settings: model.settings,
        drafts: { personal: model.draftPersonal, work: model.draftWork },
        editing: model.editingEnv,
        notice: model.settingsNotice,
        dismissable: model.settings.mode !== "unconfigured",
        onEditDraft: (env, value) => Message.EditedDraft({ env, value }),
        onStartEditing: (env) => Message.StartedEditingDraft({ env }),
        onFinishEditing: Message.FinishedEditingDraft(),
        onPaste: (env) => Message.PressedPaste({ env }),
        onClearDraft: (env) => Message.ClearedDraft({ env }),
        onSave: Message.PressedSaveSettings(),
        onClear: Message.PressedClearSettings(),
        onUseDemo: Message.PressedUseDemo(),
        onClose: Message.ClosedSettings()
      })

    // The outermost view is full-bleed and dark, so wherever the native root
    // view reaches (under the Mac's title bar, the iPhone's status bar and home
    // indicator) is never the default white. The safe-area inset applies inside it.
    const root = (testID: string, content: typeof stage) =>
      h.view
        .prop("testID", testID)
        .style({ flex: 1, backgroundColor: Nocturne.colors.void })
        .children(
          SafeArea(h).style({ flex: 1 }).children(
            h.view.style({ flex: 1, position: "relative" }).children(content, settingsSheet)
          )
        )

    if (isMac) {
      return root(
        "app-root-mac",
        h.view
          .style({ flex: 1 })
          .children(
            renderMacTitlebar(h, model.activeSpeaker.environment, {
              onOpen: Message.OpenedSettings(),
              attention: model.phase === "Offline"
            }),
            h.view
              .style({ flex: 1, flexDirection: "row" })
              .children(
                MacSidebar(h, {
                  agents: model.agents,
                  focusedAgentId: model.focusedAgentId,
                  activeSpeakerAgentId: model.activeSpeaker.agentId,
                  onFocusAgent: (agentId) => Message.SelectedAgent({ agentId })
                }),
                stage
              )
          )
      )
    }

    return root("app-root-ios", stage)
  }
})
