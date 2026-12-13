import { Animation, Pan, Pressable } from "@effect/ui-native/kit"
import * as Native from "@effect/ui-native/Native"
import type { NotSpokenAttachment, TranscriptItem } from "@swa/protocol"
import { easeOut, Nocturne } from "../theme/Nocturne.ts"

/** The transcript's scroll view, so a Command can scroll it to the newest line. */
export const TranscriptScroll = Native.ref("TranscriptScroll")

export interface TranscriptSheetProps<Msg> {
  readonly items: ReadonlyArray<TranscriptItem>
  readonly expandedAttachments: ReadonlyArray<string>
  readonly reduceMotion: boolean
  readonly onClose: Msg
  readonly onToggleAttachment: (attachmentKey: string) => Msg
  /** The scroll view laid out or its content grew: scroll to the end. */
  readonly onContentChanged: Msg
}

const attachmentNoun = (attachment: NotSpokenAttachment): string =>
  attachment.kind === "diff" ? "diff" : attachment.kind === "paths" ? "files" : "code"

const speakerColor = (item: TranscriptItem): string =>
  item.speaker === "you"
    ? Nocturne.colors.ink35
    : item.speaker === "host"
    ? Nocturne.colors.pearl
    : item.colorHex

const renderItem = <Msg>(h: Native.H<Msg>, props: TranscriptSheetProps<Msg>, item: TranscriptItem) =>
  h.view
    .key(item.id)
    .prop("testID", `transcript-line-${item.id}`)
    .style({ gap: 5 })
    .children(
      h.text
        .prop("numberOfLines", 1)
        .style({ ...Nocturne.type.label, color: speakerColor(item) })
        .children(item.speaker === "you" ? "You" : item.agentName),
      h.text
        .prop("selectable", true)
        .style({
          ...Nocturne.type.body,
          color: item.speaker === "you" ? Nocturne.colors.ink60 : Nocturne.colors.ink
        })
        .children(item.text),
      ...item.attachments.map((attachment, index) => {
        const key = `${item.id}-att-${index}`
        const open = props.expandedAttachments.includes(key)
        return h.view
          .key(key)
          .style({ gap: 6, marginTop: 2 })
          .children(
            Pressable(h, {
              onPress: props.onToggleAttachment(key),
              props: { pressedStyle: { opacity: 0.6 }, hitSlop: 10 }
            })
              .prop("testID", `attachment-toggle-${key}`)
              .prop("role", "button")
              .prop("accessibilityState", { expanded: open })
              .style({ alignSelf: "flex-start", paddingVertical: 4 })
              .children(
                h.text
                  .prop("numberOfLines", 1)
                  .style({ ...Nocturne.type.hint, color: Nocturne.colors.ink35 })
                  .children(`${open ? "Hide" : "Show"} ${attachmentNoun(attachment)} · ${attachment.label}`)
              ),
            open &&
              h.text
                .prop("testID", `attachment-body-${key}`)
                .prop("selectable", true)
                .style({ ...Nocturne.type.mono, color: Nocturne.colors.ink60 })
                .children(attachment.body)
          )
      })
    )

/**
 * The transcript: a full-height sheet on the black canvas, oldest line at
 * the top and the newest at the bottom, scrolled to the end. Each line is
 * the speaker's name as a small caps label in their colour over the text;
 * what was not spoken (code, diffs, paths) hides behind a quiet toggle.
 * A swipe down on its top edge, or Close, closes it.
 */
export const TranscriptSheet = <Msg>(h: Native.H<Msg>, props: TranscriptSheetProps<Msg>) =>
  h.view
    .prop("testID", "transcript-sheet")
    .prop("accessibilityViewIsModal", true)
    .style({
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      zIndex: 30,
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
        onEnd: (g) => g.dy > Nocturne.layout.swipeDistance ? props.onClose : undefined,
        props: { axis: "y", threshold: 12 }
      })
        .prop("testID", "transcript-header")
        .style({
          height: 52,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 24
        })
        .children(
          h.text
            .prop("role", "heading")
            .style({ ...Nocturne.type.label, color: Nocturne.colors.ink35 })
            .children("History"),
          Pressable(h, {
            onPress: props.onClose,
            props: { pressedStyle: { opacity: 0.6 }, hitSlop: 12 }
          })
            .prop("testID", "transcript-close")
            .prop("role", "button")
            .prop("accessibilityLabel", "Close history")
            .style({ minHeight: Nocturne.layout.target, justifyContent: "center" })
            .children(
              h.text
                .style({ ...Nocturne.type.action, color: Nocturne.colors.ink60 })
                .children("Close")
            )
        ),
      h.scroll
        .ref(TranscriptScroll)
        .prop("testID", "transcript-scroll")
        .on("contentSizeChange", props.onContentChanged)
        .style({ flex: 1 })
        .contentContainerStyle({
          flexGrow: 1,
          justifyContent: "flex-end",
          paddingHorizontal: 24,
          paddingTop: 8,
          paddingBottom: 32,
          gap: 22
        })
        .children(
          props.items.length === 0 &&
            h.text
              .prop("testID", "transcript-empty")
              .style({ ...Nocturne.type.body, color: Nocturne.colors.ink35, textAlign: "center" })
              .children("Nothing said yet."),
          ...props.items.map((item) => renderItem(h, props, item))
        )
    )
