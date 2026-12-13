import { Animation, Pan, Pressable } from "@effect/ui-native/kit"
import type * as Native from "@effect/ui-native/Native"
import type { Environment } from "@swa/protocol"
import type { EnvConnectionState } from "../services/GatewayClient.ts"
import type { GatewaySettingsState } from "../services/GatewaySettings.ts"
import { GATEWAY_URL_PLACEHOLDER, maskGatewayUrl, parseGatewayUrl, urlFor } from "../settings/gatewayUrl.ts"
import { easeOut, Nocturne } from "../theme/Nocturne.ts"

export interface GatewayDrafts {
  readonly personal: string
  readonly work: string
}

export interface GatewaySettingsPanelProps<Msg> {
  readonly settings: GatewaySettingsState
  readonly drafts: GatewayDrafts
  readonly editing: Environment | null
  readonly notice: string | null
  /** False on the launch screen with nothing configured: Save or the demo are the ways out. */
  readonly dismissable: boolean
  readonly reduceMotion: boolean
  readonly onEditDraft: (env: Environment, value: string) => Msg
  readonly onStartEditing: (env: Environment) => Msg
  readonly onFinishEditing: Msg
  readonly onPaste: (env: Environment) => Msg
  readonly onClearDraft: (env: Environment) => Msg
  readonly onSave: Msg
  readonly onClear: Msg
  readonly onUseDemo: Msg
  readonly onClose: Msg
}

interface StatusView {
  readonly label: string
  readonly detail: string | null
  readonly color: string
}

/** The field's caps label: the first gateway, then the optional second. */
const fieldLabel = (env: Environment) => env === "personal" ? "Gateway" : "Second gateway (optional)"

/** What one gateway's status line says. */
export const envStatusView = (settings: GatewaySettingsState, env: Environment): StatusView => {
  const saved = urlFor(settings, env)
  const quiet = Nocturne.colors.ink35
  if (settings.mode === "loading") return { label: "Loading…", detail: null, color: quiet }
  if (settings.mode === "demo") {
    return { label: saved ? "Saved · demo active" : "Not set", detail: null, color: quiet }
  }
  const state: EnvConnectionState = settings.status[env]
  switch (state._tag) {
    case "NotSet":
      return { label: "Not set", detail: null, color: quiet }
    case "Connecting":
      return { label: state.attempt === 0 ? "Connecting…" : "Reconnecting…", detail: null, color: Nocturne.colors.ink60 }
    case "Connected":
      return { label: "Connected", detail: null, color: Nocturne.colors.ink }
    case "Failed":
      return {
        label: "Failed",
        detail: `${state.reason}. Retrying${state.attempt > 1 ? ` (attempt ${state.attempt})` : ""}…`,
        color: Nocturne.colors.amber
      }
  }
}

/** A text-only action with a full-size touch target. */
const textAction = <Msg>(
  h: Native.H<Msg>,
  options: {
    readonly testID: string
    readonly label: string
    readonly onPress: Msg
    readonly color: string
    readonly size?: number
    readonly weight?: "400" | "500" | "600"
    readonly disabled?: boolean
    readonly accessibilityLabel?: string
  }
) =>
  Pressable(h, {
    onPress: options.onPress,
    props: { disabled: options.disabled ?? false, pressedStyle: { opacity: 0.55 }, hitSlop: 8 }
  })
    .prop("testID", options.testID)
    .prop("role", "button")
    .prop("accessibilityLabel", options.accessibilityLabel ?? options.label)
    .style({
      minHeight: Nocturne.layout.target,
      minWidth: Nocturne.layout.target,
      justifyContent: "center",
      alignItems: "center"
    })
    .children(
      h.text
        .style({
          color: options.disabled ? Nocturne.colors.ink14 : options.color,
          fontSize: options.size ?? 13,
          fontWeight: options.weight ?? "500"
        })
        .children(options.label)
    )

const renderField = <Msg>(h: Native.H<Msg>, props: GatewaySettingsPanelProps<Msg>, env: Environment) => {
  const draft = props.drafts[env]
  const trimmed = draft.replace(/\s+/g, "")
  const parsed = trimmed.length > 0 ? parseGatewayUrl(trimmed) : null
  const status = envStatusView(props.settings, env)
  const saved = urlFor(props.settings, env) ?? ""
  const editing = props.editing === env
  const unsaved = props.settings.mode !== "loading" && trimmed !== saved
  const invalid = parsed?._tag === "Invalid"
  const hint = parsed?._tag === "Invalid"
    ? { text: parsed.reason, color: Nocturne.colors.amber, id: `gateway-error-${env}` }
    : parsed?._tag === "Valid" && parsed.value.warning !== null
    ? { text: parsed.value.warning, color: Nocturne.colors.ink60, id: `gateway-warning-${env}` }
    : unsaved
    ? {
      text: trimmed.length === 0 ? "Will be removed when you save." : "Not saved yet.",
      color: Nocturne.colors.ink35,
      id: `gateway-unsaved-${env}`
    }
    : null
  const underline = invalid ? Nocturne.colors.amber : editing ? Nocturne.colors.pearl : Nocturne.colors.ink14

  const box = editing
    ? h.input
      .prop("testID", `gateway-input-${env}`)
      .prop("accessibilityLabel", `${fieldLabel(env)} URL`)
      .prop("multiline", true)
      .prop("autoFocus", true)
      .prop("autoCapitalize", "none")
      .prop("autoCorrect", false)
      .prop("keyboardType", "url")
      .prop("placeholderTextColor", Nocturne.colors.ink35)
      .prop("selectionColor", Nocturne.colors.pearl)
      .placeholder(GATEWAY_URL_PLACEHOLDER)
      .value(draft)
      .on("input", ({ value }) => props.onEditDraft(env, value))
      .on("blur", props.onFinishEditing)
      .style({
        minHeight: 44,
        maxHeight: 110,
        paddingHorizontal: 0,
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: underline,
        color: Nocturne.colors.ink,
        ...Nocturne.type.mono,
        textAlignVertical: "top"
      })
    : Pressable(h, { onPress: props.onStartEditing(env), props: { pressedStyle: { opacity: 0.7 } } })
      .prop("testID", `gateway-masked-${env}`)
      .prop("role", "button")
      .prop(
        "accessibilityLabel",
        trimmed ? `${fieldLabel(env)} URL, token hidden. Tap to edit.` : `Set the ${fieldLabel(env).toLowerCase()} URL`
      )
      .style({
        minHeight: 44,
        justifyContent: "center",
        paddingVertical: 10,
        borderBottomWidth: 1,
        borderBottomColor: underline
      })
      .children(
        h.text
          .prop("testID", `gateway-masked-text-${env}`)
          .prop("numberOfLines", 2)
          .style({ ...Nocturne.type.mono, color: trimmed ? Nocturne.colors.ink60 : Nocturne.colors.ink35 })
          .children(trimmed ? maskGatewayUrl(trimmed) : "Tap to type, or paste")
      )

  return h.view
    .key(env)
    .prop("testID", `gateway-field-${env}`)
    .style({ gap: 2 })
    .children(
      h.view
        .style({ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 12 })
        .children(
          h.text
            .style({ ...Nocturne.type.label, color: Nocturne.colors.ink35, flexShrink: 1 })
            .children(fieldLabel(env)),
          h.view
            .prop("testID", `gateway-status-${env}`)
            .children(
              h.text
                .prop("testID", `gateway-status-label-${env}`)
                .style({ fontSize: 12, fontWeight: "500", color: status.color })
                .children(status.label)
            )
        ),
      box,
      status.detail !== null &&
        h.text
          .prop("testID", `gateway-status-detail-${env}`)
          .prop("numberOfLines", 3)
          .style({ fontSize: 12, lineHeight: 16, color: Nocturne.colors.ink60, marginTop: 6 })
          .children(status.detail),
      hint !== null &&
        h.text
          .prop("testID", hint.id)
          .style({ fontSize: 12, lineHeight: 16, color: hint.color, marginTop: 6 })
          .children(hint.text),
      h.view
        .style({ flexDirection: "row", gap: 20 })
        .children(
          textAction(h, {
            testID: `gateway-paste-${env}`,
            label: "Paste",
            accessibilityLabel: `Paste the ${fieldLabel(env).toLowerCase()} URL`,
            onPress: props.onPaste(env),
            color: Nocturne.colors.ink60
          }),
          textAction(h, {
            testID: `gateway-clear-${env}`,
            label: "Clear",
            accessibilityLabel: `Clear the ${fieldLabel(env).toLowerCase()} URL`,
            onPress: props.onClearDraft(env),
            color: Nocturne.colors.ink60,
            disabled: draft.length === 0
          })
        )
    )
}

const storageText = (settings: GatewaySettingsState): string | null => {
  if (settings.personalUrl === null && settings.workUrl === null) return null
  switch (settings.storage) {
    case "keychain":
      return "Saved in the Keychain on this device."
    case "preferences":
      return "Saved in app preferences (the Keychain was unavailable in this build)."
    case "memory":
      return "Saved for this session."
    case null:
      return null
  }
}

/**
 * Pairing: a full-height sheet on the black canvas with two underlined
 * fields (the gateway and an optional second one), one quiet status line
 * per gateway, and text-only actions. It pastes, masks, validates, saves
 * and connects, or starts the demo. It is the one screen the user types on.
 */
export const GatewaySettingsPanel = <Msg>(h: Native.H<Msg>, props: GatewaySettingsPanelProps<Msg>) => {
  const { settings } = props
  const storage = storageText(settings)

  return h.view
    .prop("testID", "settings-screen")
    .prop("accessibilityViewIsModal", true)
    .style({
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      zIndex: 40,
      backgroundColor: Nocturne.colors.canvas
    })
    .pipe(
      Animation.style(
        { opacity: 1, transform: [{ translateY: 0 }] },
        props.reduceMotion
          ? Animation.immediate
          : Animation.timing({ duration: Nocturne.motion.sheetMs, easing: easeOut }),
        { opacity: 0, transform: [{ translateY: 24 }] }
      )
    )
    .children(
      Pan(h, {
        onEnd: (g) => props.dismissable && g.dy > Nocturne.layout.swipeDistance ? props.onClose : undefined,
        props: { axis: "y", threshold: 12 }
      })
        .prop("testID", "settings-header")
        .style({
          minHeight: 52,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "flex-end",
          paddingHorizontal: 24
        })
        .children(
          props.dismissable &&
            textAction(h, {
              testID: "settings-close",
              label: "Done",
              accessibilityLabel: "Close settings",
              onPress: props.onClose,
              color: Nocturne.colors.ink60,
              size: 15
            })
        ),
      h.scroll
        .prop("testID", "settings-scroll")
        .keyboardShouldPersistTaps("handled")
        .style({ flex: 1 })
        .contentContainerStyle({ alignItems: "center", paddingHorizontal: 28, paddingBottom: 40 })
        .children(
          h.view
            .prop("testID", "settings-card")
            .style({ width: "100%", maxWidth: Nocturne.layout.captionMaxWidth, gap: 30 })
            .children(
              h.view
                .style({ gap: 8 })
                .children(
                  h.text
                    .prop("testID", "settings-title")
                    .prop("role", "heading")
                    .style({ color: Nocturne.colors.ink, fontSize: 22, fontWeight: "600", letterSpacing: -0.3 })
                    .children("Connect your agents"),
                  h.text
                    .style({ color: Nocturne.colors.ink35, fontSize: 13, lineHeight: 18 })
                    .children("Copy the URL your gateway prints, token included, and it pairs by itself. It stays on this device.")
                ),
              renderField(h, props, "personal"),
              renderField(h, props, "work"),
              (storage !== null || settings.storageError !== null || props.notice !== null) &&
                h.view
                  .style({ gap: 6 })
                  .children(
                    (storage !== null || settings.storageError !== null) &&
                      h.text
                        .prop("testID", "settings-storage")
                        .style({
                          fontSize: 12,
                          lineHeight: 16,
                          color: settings.storageError !== null ? Nocturne.colors.amber : Nocturne.colors.ink35
                        })
                        .children(settings.storageError ?? storage),
                    props.notice !== null &&
                      h.text
                        .prop("testID", "settings-notice")
                        .prop("accessibilityLiveRegion", "polite")
                        .style({ fontSize: 13, lineHeight: 18, color: Nocturne.colors.amber })
                        .children(props.notice)
                  ),
              h.view
                .style({ alignItems: "flex-start", gap: 2 })
                .children(
                  textAction(h, {
                    testID: "settings-save",
                    label: "Save",
                    accessibilityLabel: "Save and connect",
                    onPress: props.onSave,
                    color: Nocturne.colors.ink,
                    size: 17,
                    weight: "600"
                  }),
                  textAction(h, {
                    testID: "settings-demo",
                    label: "Try the demo",
                    onPress: props.onUseDemo,
                    color: Nocturne.colors.ink60,
                    size: 15
                  }),
                  textAction(h, {
                    testID: "settings-clear",
                    label: "Forget",
                    accessibilityLabel: "Forget saved gateways",
                    onPress: props.onClear,
                    color: Nocturne.colors.ink35,
                    size: 15
                  })
                ),
              settings.mode === "unconfigured" &&
                h.text
                  .prop("testID", "settings-first-run")
                  .style({ color: Nocturne.colors.ink35, fontSize: 12, lineHeight: 17 })
                  .children("No gateway yet? Try the demo. To pair one later, hold anywhere on the screen.")
            )
        )
    )
}
