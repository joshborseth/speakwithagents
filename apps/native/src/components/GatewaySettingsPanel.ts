import { Glass, Pressable, SFSymbol } from "@effect/ui-native/kit"
import type * as Native from "@effect/ui-native/Native"
import type { Environment } from "@swa/protocol"
import type { EnvConnectionState } from "../services/GatewayClient.ts"
import type { GatewaySettingsState } from "../services/GatewaySettings.ts"
import { GATEWAY_URL_PLACEHOLDER, maskGatewayUrl, parseGatewayUrl, urlFor } from "../settings/gatewayUrl.ts"
import { envTheme, Nocturne } from "../theme/Nocturne.ts"

export interface GatewayDrafts {
  readonly personal: string
  readonly work: string
}

export interface GatewaySettingsPanelProps<Msg> {
  readonly isMac: boolean
  readonly settings: GatewaySettingsState
  readonly drafts: GatewayDrafts
  readonly editing: Environment | null
  readonly notice: string | null
  /** False on the launch screen with nothing configured: Save or demo are the ways out. */
  readonly dismissable: boolean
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
  readonly bg: string
  readonly line: string
}

const neutral = { color: Nocturne.colors.ink3, bg: Nocturne.colors.glass, line: Nocturne.colors.hair }

/** What one environment's status pill says. */
export const envStatusView = (
  settings: GatewaySettingsState,
  env: Environment
): StatusView => {
  const saved = urlFor(settings, env)
  if (settings.mode === "loading") return { label: "Loading…", detail: null, ...neutral }
  if (settings.mode === "demo") {
    return { label: saved ? "Saved · demo active" : "Not set", detail: null, ...neutral }
  }
  const state: EnvConnectionState = settings.status[env]
  switch (state._tag) {
    case "NotSet":
      return { label: "Not set", detail: null, ...neutral }
    case "Connecting":
      return {
        label: state.attempt === 0 ? "Connecting…" : "Reconnecting…",
        detail: null,
        color: Nocturne.colors.ink2,
        bg: Nocturne.colors.glass2,
        line: Nocturne.colors.hairStrong
      }
    case "Connected":
      return {
        label: "Connected",
        detail: null,
        color: Nocturne.colors.done,
        bg: Nocturne.colors.doneBg,
        line: Nocturne.colors.doneLine
      }
    case "Failed":
      return {
        label: "Failed",
        detail: `${state.reason}. Retrying${state.attempt > 1 ? ` (attempt ${state.attempt})` : ""}…`,
        color: Nocturne.colors.error,
        bg: Nocturne.colors.errorBg,
        line: Nocturne.colors.errorLine
      }
  }
}

const smallButton = <Msg>(
  h: Native.H<Msg>,
  options: {
    readonly testID: string
    readonly label: string
    readonly symbol: string
    readonly onPress: Msg
    readonly disabled?: boolean
  }
) =>
  Pressable(h, {
    onPress: options.onPress,
    props: { disabled: options.disabled ?? false, pressedStyle: { opacity: 0.7 }, hitSlop: 6 }
  })
    .prop("testID", options.testID)
    .prop("role", "button")
    .prop("accessibilityLabel", options.label)
    .style({
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 11,
      paddingVertical: 6,
      borderRadius: Nocturne.radii.pill,
      backgroundColor: Nocturne.colors.glass,
      borderWidth: 1,
      borderColor: Nocturne.colors.hair,
      opacity: options.disabled ? 0.45 : 1
    })
    .children(
      SFSymbol(h, {
        props: { name: options.symbol, size: 12, weight: "medium", tint: Nocturne.colors.ink2 },
        fallback: null
      }),
      h.text
        .style({ color: Nocturne.colors.ink, fontSize: 12, fontWeight: "500" })
        .children(options.label)
    )

const renderField = <Msg>(
  h: Native.H<Msg>,
  props: GatewaySettingsPanelProps<Msg>,
  env: Environment
) => {
  const theme = envTheme(env)
  const draft = props.drafts[env]
  const trimmed = draft.replace(/\s+/g, "")
  const parsed = trimmed.length > 0 ? parseGatewayUrl(trimmed) : null
  const status = envStatusView(props.settings, env)
  const saved = urlFor(props.settings, env) ?? ""
  const editing = props.editing === env
  const unsaved = props.settings.mode !== "loading" && trimmed !== saved
  const hint = parsed?._tag === "Invalid"
    ? { text: parsed.reason, color: Nocturne.colors.error, id: `gateway-error-${env}` }
    : parsed?._tag === "Valid" && parsed.value.warning !== null
    ? { text: parsed.value.warning, color: Nocturne.colors.personal, id: `gateway-warning-${env}` }
    : unsaved
    ? { text: trimmed.length === 0 ? "Will be removed when you save." : "Not saved yet.", color: Nocturne.colors.ink3, id: `gateway-unsaved-${env}` }
    : null

  const box = editing
    ? h.input
      .prop("testID", `gateway-input-${env}`)
      .prop("accessibilityLabel", `${theme.label} gateway URL`)
      .prop("multiline", true)
      .prop("autoFocus", true)
      .prop("autoCapitalize", "none")
      .prop("autoCorrect", false)
      .prop("keyboardType", "url")
      .prop("placeholderTextColor", Nocturne.colors.ink3)
      .prop("selectionColor", theme.color)
      .placeholder(GATEWAY_URL_PLACEHOLDER)
      .value(draft)
      .on("input", ({ value }) => props.onEditDraft(env, value))
      .on("blur", props.onFinishEditing)
      .style({
        minHeight: 64,
        maxHeight: 120,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: Nocturne.radii.card,
        backgroundColor: Nocturne.colors.codeBg,
        borderWidth: 1,
        borderColor: theme.line,
        color: Nocturne.colors.ink,
        fontSize: 13,
        fontFamily: "Menlo",
        textAlignVertical: "top"
      })
    : Pressable(h, {
      onPress: props.onStartEditing(env),
      props: { pressedStyle: { opacity: 0.8 } }
    })
      .prop("testID", `gateway-masked-${env}`)
      .prop("role", "button")
      .prop("accessibilityLabel", trimmed ? `${theme.label} gateway URL, token hidden. Tap to edit.` : `Set ${theme.label} gateway URL`)
      .style({
        minHeight: 48,
        justifyContent: "center",
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: Nocturne.radii.card,
        backgroundColor: Nocturne.colors.codeBg,
        borderWidth: 1,
        borderColor: Nocturne.colors.hair
      })
      .children(
        h.text
          .prop("testID", `gateway-masked-text-${env}`)
          .prop("numberOfLines", 2)
          .style({
            color: trimmed ? Nocturne.colors.codeText : Nocturne.colors.ink3,
            fontSize: 13,
            fontFamily: "Menlo"
          })
          .children(trimmed ? maskGatewayUrl(trimmed) : "Tap to type, or use Paste")
      )

  return h.view
    .key(env)
    .prop("testID", `gateway-field-${env}`)
    .style({ gap: 8 })
    .children(
      h.view
        .style({ flexDirection: "row", alignItems: "center", gap: 8 })
        .children(
          h.view.style({
            width: 8,
            height: 8,
            borderRadius: theme.dotRadius,
            backgroundColor: theme.color
          }),
          h.text
            .style({ color: Nocturne.colors.ink, fontSize: 14, fontWeight: "600", flex: 1 })
            .children(`${theme.label} gateway`),
          h.view
            .prop("testID", `gateway-status-${env}`)
            .style({
              paddingHorizontal: 9,
              paddingVertical: 3,
              borderRadius: Nocturne.radii.pill,
              backgroundColor: status.bg,
              borderWidth: 1,
              borderColor: status.line
            })
            .children(
              h.text
                .prop("testID", `gateway-status-label-${env}`)
                .style({ color: status.color, fontSize: 11, fontWeight: "600" })
                .children(status.label)
            )
        ),
      status.detail !== null &&
        h.text
          .prop("testID", `gateway-status-detail-${env}`)
          .prop("numberOfLines", 3)
          .style({ color: Nocturne.colors.offlineText, fontSize: 12 })
          .children(status.detail),
      box,
      h.view
        .style({ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" })
        .children(
          smallButton(h, {
            testID: `gateway-paste-${env}`,
            label: "Paste",
            symbol: "doc.on.clipboard",
            onPress: props.onPaste(env)
          }),
          smallButton(h, {
            testID: `gateway-clear-${env}`,
            label: "Clear",
            symbol: "xmark",
            onPress: props.onClearDraft(env),
            disabled: draft.length === 0
          }),
          hint !== null &&
            h.text
              .prop("testID", hint.id)
              .style({ color: hint.color, fontSize: 12, flexShrink: 1, flexBasis: "100%" })
              .children(hint.text)
        )
    )
}

const footerButton = <Msg>(
  h: Native.H<Msg>,
  options: {
    readonly testID: string
    readonly label: string
    readonly onPress: Msg
    readonly kind: "primary" | "secondary" | "danger"
  }
) => {
  const style = options.kind === "primary"
    ? { bg: Nocturne.colors.ink, fg: Nocturne.colors.inkOnLight, line: "transparent" }
    : options.kind === "danger"
    ? { bg: "transparent", fg: Nocturne.colors.error, line: Nocturne.colors.errorLine }
    : { bg: Nocturne.colors.glass2, fg: Nocturne.colors.ink, line: Nocturne.colors.hairStrong }
  return Pressable(h, {
    onPress: options.onPress,
    props: { pressedStyle: { opacity: 0.8, transform: [{ scale: 0.98 }] }, hitSlop: 4 }
  })
    .prop("testID", options.testID)
    .prop("role", "button")
    .prop("accessibilityLabel", options.label)
    .style({
      height: 44,
      paddingHorizontal: 20,
      borderRadius: Nocturne.radii.pill,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: style.bg,
      borderWidth: 1,
      borderColor: style.line
    })
    .children(
      h.text
        .style({ color: style.fg, fontSize: 14, fontWeight: "600" })
        .children(options.label)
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
 * Nocturne glass sheet for the Personal and Work gateway URLs: paste, mask,
 * validate, save and connect, or fall back to the demo agents.
 */
export const GatewaySettingsPanel = <Msg>(h: Native.H<Msg>, props: GatewaySettingsPanelProps<Msg>) => {
  const { isMac, settings } = props
  const storage = storageText(settings)

  const card = Glass(h, { props: { cornerRadius: isMac ? Nocturne.radii.popover : Nocturne.radii.sheet, material: "hudWindow" } })
    .prop("testID", "settings-card")
    .style({
      width: isMac ? 540 : "100%",
      maxWidth: 600,
      maxHeight: "100%",
      flexShrink: 1,
      borderRadius: isMac ? Nocturne.radii.popover : Nocturne.radii.sheet,
      backgroundColor: Nocturne.colors.surface,
      borderWidth: 1,
      borderColor: Nocturne.colors.hairStrong,
      overflow: "hidden"
    })
    .children(
      h.view
        .style({
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 20,
          paddingTop: 18,
          paddingBottom: 12,
          borderBottomWidth: 1,
          borderBottomColor: Nocturne.colors.hair,
          gap: 10
        })
        .children(
          h.view
            .style({ flex: 1, gap: 3 })
            .children(
              h.text
                .prop("testID", "settings-title")
                .style({ color: Nocturne.colors.ink, fontSize: 18, fontWeight: "600" })
                .children("Gateways"),
              h.text
                .style({ color: Nocturne.colors.ink3, fontSize: 12.5, lineHeight: 17 })
                .children("Paste the URL your gateway prints, token included. It stays on this device.")
            ),
          props.dismissable &&
            Pressable(h, { onPress: props.onClose, props: { pressedStyle: { opacity: 0.75 }, hitSlop: 8 } })
              .prop("testID", "settings-close")
              .prop("role", "button")
              .prop("accessibilityLabel", "Close settings")
              .style({
                backgroundColor: Nocturne.colors.glass,
                borderWidth: 1,
                borderColor: Nocturne.colors.hair,
                borderRadius: Nocturne.radii.pill,
                paddingHorizontal: 13,
                paddingVertical: 5
              })
              .children(
                h.text
                  .style({ color: Nocturne.colors.ink, fontSize: 12.5, fontWeight: "500" })
                  .children("Done")
              )
        ),
      h.scroll
        .prop("testID", "settings-scroll")
        .keyboardShouldPersistTaps("handled")
        .style({ flexShrink: 1 })
        .contentContainerStyle({ paddingHorizontal: 20, paddingTop: 16, paddingBottom: 20, gap: 22 })
        .children(
          renderField(h, props, "personal"),
          renderField(h, props, "work"),
          (storage !== null || settings.storageError !== null) &&
            h.text
              .prop("testID", "settings-storage")
              .style({
                color: settings.storageError !== null ? Nocturne.colors.error : Nocturne.colors.ink3,
                fontSize: 12
              })
              .children(settings.storageError ?? storage),
          props.notice !== null &&
            h.text
              .prop("testID", "settings-notice")
              .style({ color: Nocturne.colors.personal, fontSize: 12.5 })
              .children(props.notice),
          h.view
            .style({
              flexDirection: isMac ? "row" : "column",
              alignItems: isMac ? "center" : "stretch",
              gap: 10
            })
            .children(
              footerButton(h, { testID: "settings-save", label: "Save & connect", onPress: props.onSave, kind: "primary" }),
              footerButton(h, { testID: "settings-demo", label: "Use demo agents", onPress: props.onUseDemo, kind: "secondary" }),
              isMac && h.view.style({ flex: 1 }),
              footerButton(h, { testID: "settings-clear", label: "Clear", onPress: props.onClear, kind: "danger" })
            ),
          props.settings.mode === "unconfigured" &&
            h.text
              .prop("testID", "settings-first-run")
              .style({ color: Nocturne.colors.ink3, fontSize: 12, lineHeight: 17 })
              .children(
                "No gateway yet? Use the demo agents to try the app; you can add a gateway later from the gear button."
              )
        )
    )

  return h.view
    .prop("testID", "settings-screen")
    .style({
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      zIndex: 40,
      backgroundColor: Nocturne.colors.scrim,
      alignItems: "center",
      justifyContent: isMac ? "center" : "flex-start",
      padding: isMac ? 32 : 10
    })
    .children(card)
}

/** The gear that opens the settings screen. */
export const SettingsButton = <Msg>(
  h: Native.H<Msg>,
  props: { readonly onPress: Msg; readonly isMac: boolean; readonly attention: boolean }
) =>
  Pressable(h, { onPress: props.onPress, props: { pressedStyle: { opacity: 0.7 }, hitSlop: 10 } })
    .prop("testID", "settings-gear")
    .prop("role", "button")
    .prop("accessibilityLabel", "Gateway settings")
    .style(
      props.isMac
        ? {
          width: 28,
          height: 26,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: 8,
          backgroundColor: Nocturne.colors.glass,
          borderWidth: 1,
          borderColor: props.attention ? Nocturne.colors.offlineLine : Nocturne.colors.hair
        }
        : {
          position: "absolute",
          top: 10,
          right: 14,
          zIndex: 14,
          width: 38,
          height: 38,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: Nocturne.radii.pill,
          backgroundColor: Nocturne.colors.glass,
          borderWidth: 1,
          borderColor: props.attention ? Nocturne.colors.offlineLine : Nocturne.colors.hair
        }
    )
    .children(
      SFSymbol(h, {
        props: { name: "gearshape", size: props.isMac ? 13 : 16, weight: "medium", tint: Nocturne.colors.ink2 },
        fallback: h.text.style({ color: Nocturne.colors.ink2, fontSize: props.isMac ? 13 : 16 }).children("⚙")
      })
    )
