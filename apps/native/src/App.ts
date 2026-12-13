// Keep exports component-only / command-only so Fast Refresh preserves state.
import { AccessibilityInfo, AppState, Dimensions, SafeArea } from "@effect/ui-native/kit"
import * as Native from "@effect/ui-native/Native"
import { HOST_PERSONA } from "@swa/protocol"
import { Effect, Option, Result, Schema, Stream } from "effect"
import { Command, Component, Renderer, Subscription, UiSchema } from "effect/ui"
import { GatewaySettingsPanel } from "./components/GatewaySettingsPanel.ts"
import {
  followsLevel,
  INITIAL_SNAPSHOT,
  Line,
  lineFor,
  orbFor,
  rosterFor,
  rosterSummary,
  ScreenSnapshot,
  surfaceLabel
} from "./components/Presence.ts"
import { Stage } from "./components/Stage.ts"
import { TranscriptScroll, TranscriptSheet } from "./components/TranscriptSheet.ts"
import { VoiceEvent, VoiceSession } from "./machine/VoiceMachine.ts"
import { AudioBridge } from "./services/AudioBridge.ts"
import { GatewayClient } from "./services/GatewayClient.ts"
import { GatewaySettings, GatewaySettingsState, INITIAL_SETTINGS_STATE } from "./services/GatewaySettings.ts"
import { Pasteboard } from "./services/GatewaySettingsStore.ts"
import { GlobalHotkeyService } from "./services/GlobalHotkeyService.ts"
import { pairingUrlsIn, validateDrafts } from "./settings/gatewayUrl.ts"
import { Nocturne } from "./theme/Nocturne.ts"

const Env = Schema.Literals(["personal", "work"])

/** The two things the screen tells the voice session: a tap, and the app leaving or returning. */
const VoiceActionSchema = Schema.Union([
  Schema.TaggedStruct("ToggledMute", {}),
  Schema.TaggedStruct("ChangedForeground", { active: Schema.Boolean })
])

const Message = UiSchema.TaggedEnum({
  TappedSurface: {},
  HeldSurface: {},
  RanAccessibilityAction: { name: Schema.String },
  OpenedTranscript: {},
  ClosedTranscript: {},
  ToggledAttachment: { key: Schema.String },
  TranscriptContentChanged: {},
  SyncedSnapshot: { snapshot: ScreenSnapshot },
  MeasuredLevel: { level: Schema.Number },
  ChangedAppState: { state: Schema.String },
  ResizedWindow: { height: Schema.Number },
  DetectedPlatform: { os: Schema.String },
  ChangedReduceMotion: { enabled: Schema.Boolean },
  HintExpired: {},
  HintFaded: {},
  LineFaded: {},
  OpenedSettings: {},
  ClosedSettings: {},
  SyncedSettings: { settings: GatewaySettingsState },
  EditedDraft: { env: Env, value: Schema.String },
  StartedEditingDraft: { env: Env },
  FinishedEditingDraft: {},
  PressedPaste: { env: Env },
  PastedDraft: { env: Env, text: Schema.NullOr(Schema.String), error: Schema.NullOr(Schema.String) },
  /** The clipboard as the first-run screen read it by itself; null when unreadable or empty. */
  ReadPairingClipboard: { text: Schema.NullOr(Schema.String) },
  /** A gateway asked, for the user, to show the transcript or go back to the orb. */
  RequestedView: { view: Schema.Literals(["transcript", "main"]) },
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

/**
 * Reads the clipboard: for a gateway field's Paste action (`personal`, `work`), or for the
 * first-run screen's pairing by itself (`pairing`, where a failure is silent).
 */
export class ReadPasteboard extends Command.Service<ReadPasteboard>()(
  "swa/ReadPasteboard",
  {
    args: { target: Schema.Literals(["personal", "work", "pairing"]) },
    success: Message
  }
) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const pasteboard = yield* Pasteboard
      return ({ target }) =>
        target === "pairing"
          ? pasteboard.readText.pipe(
            Effect.match({
              onSuccess: (text) => Message.ReadPairingClipboard({ text }),
              onFailure: () => Message.ReadPairingClipboard({ text: null })
            })
          )
          : pasteboard.readText.pipe(
            Effect.match({
              onSuccess: (text) => Message.PastedDraft({ env: target, text, error: null }),
              onFailure: (error) => Message.PastedDraft({ env: target, text: null, error: error.message })
            })
          )
    })
  )
}

/** Sends the screen's two events to the voice session. */
export class DispatchVoiceAction extends Command.Service<DispatchVoiceAction>()(
  "swa/DispatchVoiceAction",
  {
    args: { action: VoiceActionSchema }
  }
) {
  static readonly layer = this.toLayer(
    Effect.gen(function*() {
      const session = yield* VoiceSession
      return ({ action }) =>
        action._tag === "ToggledMute"
          ? session.send(VoiceEvent.ToggledMute)
          : session.send(VoiceEvent.ForegroundChanged({ active: action.active }))
    })
  )
}

/** Scrolls the transcript to its newest line; does nothing while it is closed. */
const ScrollTranscriptToEnd = Command.make(
  "swa/ScrollTranscriptToEnd",
  { args: {} },
  () =>
    Effect.flatMap(
      Renderer.Refs.use((refs) => refs.lookup(TranscriptScroll)),
      (node) =>
        Native.Host.useSync((host) => {
          if (Option.isSome(node)) host.scrollToEnd(node.value, false)
          return Component.noop
        })
    )
)

const HomeModel = Schema.Struct({
  snapshot: ScreenSnapshot,
  level: Schema.Number,
  appState: Schema.String,
  /** `Platform.OS`: "ios" or "macos"; the layout is the same, only words and gestures differ. */
  os: Schema.String,
  reduceMotion: Schema.Boolean,
  windowHeight: Schema.Number,
  /** The line on screen; kept while it fades out after the snapshot drops it. */
  line: Schema.NullOr(Line),
  lineLeaving: Schema.Boolean,
  hint: Schema.Literals(["shown", "leaving", "gone"]),
  sheet: Schema.Literals(["none", "transcript", "settings"]),
  expandedAttachments: Schema.Array(Schema.String),
  settings: GatewaySettingsState,
  draftPersonal: Schema.String,
  draftWork: Schema.String,
  editingEnv: Schema.NullOr(Env),
  settingsNotice: Schema.NullOr(Schema.String),
  /**
   * Whether the first-run screen pairs from the clipboard by itself. Off once the user
   * forgets their gateways: the URL they just forgot may still be on the clipboard.
   */
  autoPair: Schema.Boolean
})

type HomeModel = typeof HomeModel.Type

const settingsVisible = (model: HomeModel) => model.sheet === "settings" || model.settings.mode === "unconfigured"

const paired = (model: HomeModel) => model.settings.mode === "live" || model.settings.mode === "demo"

/** The first-run screen reads the clipboard by itself only with nothing typed or saved. */
const mayAutoPair = (model: HomeModel) =>
  model.autoPair &&
  model.settings.mode === "unconfigured" &&
  model.draftPersonal.trim() === "" &&
  model.draftWork.trim() === "" &&
  model.editingEnv === null

const readPairingClipboard = ReadPasteboard.make({ target: "pairing" })

/** The next line state: a new line shows at once; a dropped one fades out first (or goes, with Reduce Motion). */
const nextLine = (
  model: HomeModel,
  snapshot: ScreenSnapshot,
  settings: GatewaySettingsState
): { readonly line: Line | null; readonly lineLeaving: boolean } => {
  const next = lineFor(snapshot, settings)
  if (next !== null) return { line: next, lineLeaving: false }
  if (model.line === null || model.reduceMotion) return { line: null, lineLeaving: false }
  return { line: model.line, lineLeaving: true }
}

const openSettings = (model: HomeModel) => ({
  sheet: "settings" as const,
  draftPersonal: model.settings.personalUrl ?? "",
  draftWork: model.settings.workUrl ?? "",
  editingEnv: null,
  settingsNotice: null
})

/** The first-launch hint: out of the blue only the orchestrator's name opens a conversation. */
const hintText = (isMac: boolean) =>
  isMac
    ? `Say “${HOST_PERSONA.name}” to talk · Click to mute · Hold for settings`
    : `Say “${HOST_PERSONA.name}” to talk · Tap to mute · Hold for settings · Swipe up for history`

export const Home = Native.component({
  name: "Home",
  props: Schema.Struct({}),
  model: HomeModel,
  message: Message
}).make({
  init: () => ({
    snapshot: INITIAL_SNAPSHOT,
    level: 0,
    appState: "active",
    os: "ios",
    reduceMotion: false,
    windowHeight: 844,
    line: null,
    lineLeaving: false,
    hint: "shown" as const,
    sheet: "none" as const,
    expandedAttachments: [],
    settings: INITIAL_SETTINGS_STATE,
    draftPersonal: "",
    draftWork: "",
    editingEnv: null,
    settingsNotice: null,
    autoPair: true
  }),
  update: {
    TappedSurface: ($) => $.run(DispatchVoiceAction.make({ action: { _tag: "ToggledMute" } })),
    HeldSurface: ($) => $.evolve(openSettings($.model)),
    RanAccessibilityAction: ($, { name }) =>
      name === "activate"
        ? $.run(DispatchVoiceAction.make({ action: { _tag: "ToggledMute" } }))
        : name === "settings"
        ? $.evolve(openSettings($.model))
        : name === "history"
        ? $.evolve({ sheet: "transcript" })
        : $.evolve({}),
    OpenedTranscript: ($) => settingsVisible($.model) ? $.evolve({}) : $.evolve({ sheet: "transcript" }),
    ClosedTranscript: ($) => $.evolve({ sheet: $.model.sheet === "transcript" ? "none" : $.model.sheet }),
    ToggledAttachment: ($, { key }) =>
      $.evolve({
        expandedAttachments: (list) => list.includes(key) ? list.filter((k) => k !== key) : [...list, key]
      }),
    TranscriptContentChanged: ($) => $.run(ScrollTranscriptToEnd.make()),
    SyncedSnapshot: ($, { snapshot }) =>
      $.evolve({
        snapshot,
        level: followsLevel(snapshot.phase) ? $.model.level : 0,
        ...nextLine($.model, snapshot, $.model.settings)
      }),
    MeasuredLevel: ($, { level }) => $.evolve({ level }),
    // Only "background" leaves the foreground: macOS reports "inactive" while
    // another app is in front, where the global hotkey still works.
    ChangedAppState: ($, { state }) =>
      state === "background" && $.model.appState !== "background"
        ? $.evolve({ appState: state }).run(
          DispatchVoiceAction.make({ action: { _tag: "ChangedForeground", active: false } })
        )
        : state === "active" && $.model.appState === "background"
        ? mayAutoPair($.model)
          // Back from copying the pairing URL elsewhere: look at the clipboard again.
          ? $.evolve({ appState: state }).run(
            DispatchVoiceAction.make({ action: { _tag: "ChangedForeground", active: true } }),
            readPairingClipboard
          )
          : $.evolve({ appState: state }).run(
            DispatchVoiceAction.make({ action: { _tag: "ChangedForeground", active: true } })
          )
        : $.evolve({ appState: state }),
    ResizedWindow: ($, { height }) => $.evolve({ windowHeight: height > 0 ? height : $.model.windowHeight }),
    DetectedPlatform: ($, { os }) => $.evolve({ os }),
    ChangedReduceMotion: ($, { enabled }) => $.evolve({ reduceMotion: enabled }),
    HintExpired: ($) => $.evolve({ hint: $.model.reduceMotion ? "gone" : "leaving" }),
    HintFaded: ($) => $.model.hint === "leaving" ? $.evolve({ hint: "gone" }) : $.evolve({}),
    LineFaded: ($) => $.model.lineLeaving ? $.evolve({ line: null, lineLeaving: false }) : $.evolve({}),
    OpenedSettings: ($) => $.evolve(openSettings($.model)),
    ClosedSettings: ($) =>
      $.evolve({
        sheet: $.model.sheet === "settings" ? "none" : $.model.sheet,
        editingEnv: null,
        settingsNotice: null
      }),
    SyncedSettings: ($, { settings }) => {
      // Saved URLs arriving at launch fill the drafts the sheet will show.
      const loaded = $.model.settings.mode === "loading" && settings.mode !== "loading"
      const step = $.evolve({
        settings,
        draftPersonal: loaded ? settings.personalUrl ?? "" : $.model.draftPersonal,
        draftWork: loaded ? settings.workUrl ?? "" : $.model.draftWork,
        ...nextLine($.model, $.model.snapshot, settings)
      })
      // The first-run screen just appeared: a pairing URL on the clipboard pairs by itself.
      return loaded && settings.mode === "unconfigured" && $.model.autoPair ? step.run(readPairingClipboard) : step
    },
    ReadPairingClipboard: ($, { text }) => {
      // Anything but one or two pairing URLs, or a screen that moved on, is left alone silently.
      const urls = text === null || !mayAutoPair($.model) ? null : pairingUrlsIn(text)
      if (urls === null) return $.evolve({})
      return $.evolve({
        sheet: "settings",
        editingEnv: null,
        settingsNotice: "Paired from the clipboard",
        draftPersonal: urls.personalUrl ?? "",
        draftWork: urls.workUrl ?? ""
      }).run(
        ApplyGatewaySettings.make({ action: { _tag: "Save", personalUrl: urls.personalUrl, workUrl: urls.workUrl } })
      )
    },
    RequestedView: ($, { view }) =>
      view === "main"
        ? $.evolve({ sheet: "none", editingEnv: null, settingsNotice: null })
        // The first-run screen stays until a gateway is paired.
        : $.model.settings.mode === "unconfigured"
        ? $.evolve({})
        : $.evolve({ sheet: "transcript", editingEnv: null, settingsNotice: null }),
    EditedDraft: ($, { env, value }) =>
      $.evolve(
        env === "personal" ? { draftPersonal: value, settingsNotice: null } : { draftWork: value, settingsNotice: null }
      ),
    StartedEditingDraft: ($, { env }) => $.evolve({ editingEnv: env }),
    FinishedEditingDraft: ($) => $.evolve({ editingEnv: null }),
    PressedPaste: ($, { env }) => $.run(ReadPasteboard.make({ target: env })),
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
        return $.evolve({ settingsNotice: "Fix the marked URL, then save again." })
      }
      const nothingSaved = $.model.settings.personalUrl === null && $.model.settings.workUrl === null
      if (result.urls.personalUrl === null && result.urls.workUrl === null && nothingSaved) {
        return $.evolve({ settingsNotice: "Paste at least one gateway URL, or try the demo." })
      }
      // Stay on the sheet (it may be the first-run one) to show each gateway connecting.
      return $.evolve({
        sheet: "settings",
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
      $.evolve({ sheet: "none", editingEnv: null, settingsNotice: null }).run(
        ApplyGatewaySettings.make({ action: { _tag: "UseDemo" } })
      ),
    PressedClearSettings: ($) =>
      $.evolve({ draftPersonal: "", draftWork: "", editingEnv: null, settingsNotice: null, autoPair: false }).run(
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
    // The orb follows the level only while someone is heard or speaking, and only on screen.
    followsLevel(model.snapshot.phase) &&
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
    // "Nova, show me" / "hide it": a gateway asks for the transcript or the orb.
    Subscription.make(
      "gateway-views",
      Stream.unwrap(Effect.map(Effect.service(GatewayClient), (gateway) => gateway.events)).pipe(
        Stream.filterMap((event) =>
          event._tag === "ViewRequested" ? Result.succeed(Message.RequestedView({ view: event.view })) : Result.failVoid
        )
      )
    ),
    // The Mac menu bar's "Settings…" and "History" items.
    Subscription.make(
      "menu-open-sheets",
      Stream.unwrap(Effect.map(Effect.service(GlobalHotkeyService), (hotkey) => hotkey.hotkeyEvents)).pipe(
        Stream.map((event): string => event._tag),
        Stream.filter((tag) => tag === "OpenSettings" || tag === "OpenTranscript"),
        Stream.map((tag) => tag === "OpenSettings" ? Message.OpenedSettings() : Message.OpenedTranscript())
      )
    ),
    Subscription.make(
      "platform",
      Stream.fromEffect(Native.Device.useSync((device) => Message.DetectedPlatform({ os: device.os })))
    ),
    // The hint leaves a few seconds after the paired screen first shows.
    model.hint === "shown" &&
      paired(model) &&
      !settingsVisible(model) &&
      Subscription.make(
        "hint-timer",
        Stream.fromEffect(Effect.as(Effect.sleep(Nocturne.motion.hintMs), Message.HintExpired()))
      ),
    // A leaving line or hint goes once its fade-out has had time to finish.
    model.lineLeaving &&
      Subscription.make(
        "line-fade",
        Stream.fromEffect(Effect.as(Effect.sleep(Nocturne.motion.fadeOutMs), Message.LineFaded()))
      ),
    model.hint === "leaving" &&
      Subscription.make(
        "hint-fade",
        Stream.fromEffect(Effect.as(Effect.sleep(Nocturne.motion.fadeOutMs), Message.HintFaded()))
      ),
    AccessibilityInfo.onChange("reduceMotion", (enabled) => Message.ChangedReduceMotion({ enabled })),
    AppState.onChange((state) => Message.ChangedAppState({ state })),
    Dimensions.onChange(({ window }) => Message.ResizedWindow({ height: window.height }))
  ],
  view: (h, model) => {
    const isMac = model.os === "macos"
    const snapshot = model.snapshot
    const roster = rosterFor(snapshot)
    const lineText = model.line === null || model.lineLeaving
      ? ""
      : [model.line.label !== null ? `${model.line.label}: ${model.line.text}` : model.line.text, model.line.detail]
        .filter((s) => s !== null && s.length > 0)
        .join(". ")

    const stage = Stage(h, {
      isMac,
      orb: orbFor(snapshot, model.level),
      line: model.line,
      lineLeaving: model.lineLeaving,
      hint: model.hint !== "gone" && paired(model) && model.sheet === "none" ? hintText(isMac) : null,
      hintLeaving: model.hint === "leaving",
      roster,
      reduceMotion: model.reduceMotion,
      phaseRaw: snapshot.phase,
      surfaceLabel: surfaceLabel(snapshot),
      surfaceValue: [lineText, rosterSummary(roster)].filter((s) => s.length > 0).join(". "),
      swipeFromY: model.windowHeight / 2,
      onTap: Message.TappedSurface(),
      onHold: Message.HeldSurface(),
      onSwipeUp: Message.OpenedTranscript(),
      onAccessibilityAction: (name) => Message.RanAccessibilityAction({ name })
    })

    const transcript = model.sheet === "transcript" &&
      TranscriptSheet(h, {
        items: snapshot.transcript,
        expandedAttachments: model.expandedAttachments,
        reduceMotion: model.reduceMotion,
        onClose: Message.ClosedTranscript(),
        onToggleAttachment: (key) => Message.ToggledAttachment({ key }),
        onContentChanged: Message.TranscriptContentChanged()
      })

    const settings = settingsVisible(model) &&
      GatewaySettingsPanel(h, {
        settings: model.settings,
        drafts: { personal: model.draftPersonal, work: model.draftWork },
        editing: model.editingEnv,
        notice: model.settingsNotice,
        dismissable: model.settings.mode !== "unconfigured",
        reduceMotion: model.reduceMotion,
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
    // reaches (under the status bar, the home indicator, the Mac's title bar)
    // is the canvas. The safe-area inset applies inside it.
    return h.view
      .prop("testID", isMac ? "app-root-mac" : "app-root-ios")
      .style({ flex: 1, backgroundColor: Nocturne.colors.canvas })
      .children(
        SafeArea(h).style({ flex: 1 }).children(
          h.view.style({ flex: 1 }).children(stage, transcript, settings)
        )
      )
  }
})
