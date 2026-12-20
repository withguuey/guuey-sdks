/**
 * The React Native per-category component kit (spec §3's override slots,
 * §3.2's RN-parity obligation): one component per `DisplayItem` variant,
 * each a THIN walk of its item — every rendering decision was already made
 * by `planTranscript`; these translate decided items into RN primitives and
 * never consult policy or invent copy. The override contract mirrors the
 * web kit: `NativeTranscriptComponents` is the component map.
 *
 * Accessibility (spec §3.2 restated over RN):
 *  - every `expanded` toggle is a `Pressable` with `accessibilityRole`
 *    "button" + `accessibilityState.expanded`;
 *  - the status line and streaming text announce via
 *    `accessibilityLiveRegion="polite"` (Android) and are `accessible`
 *    grouped nodes for screen readers on both platforms;
 *  - R10 prompts are a live-region group so their appearance announces
 *    (RN has no document focus to move — the web kit's focus contract maps
 *    to announcement here);
 *  - there are NO decorative animations in the native defaults, so
 *    reduce-motion holds trivially at this tier (the transcript's scroll
 *    animation is where motion lives — see `transcript.tsx`).
 *
 * The R6 DEFAULT is the documented native default-gap: the kit ships
 * WITHOUT a WebView dependency, so the default `view` renderer is a
 * labeled placeholder (`strings.viewSandboxUnavailable`) — never blank —
 * and a host app supplies its own WebView-based mount as the `view` slot
 * override (portal's card machinery is the reference consumer).
 */
import { useState, type ComponentType, type ReactNode } from "react";
import { Image, Pressable, ScrollView, Text, View } from "react-native";
import type { PreGenerationRefusal, ResolvedViewMount, ViewHostPhase } from "@guuey/mcp-apps-host";
import type { ChatStrings } from "../strings.js";
import type { MediaChipReason } from "../media.js";
import type {
  CitationsItem,
  CodeItem,
  CompactionItem,
  DataResultItem,
  DisplayItem,
  ErrorItem,
  HistoryBoundaryItem,
  ItemKey,
  MediaItem,
  NoticeItem,
  PromptItem,
  ReasoningItem,
  StatusLineItem,
  TapItem,
  ToolGroupItem,
  ToolItem,
  UnknownItem,
  UserMessageItem,
  TextItem,
  ThreadClosedNotice,
  ViewMountItem,
  ViewRefItem,
} from "../types.js";
import { Linking } from "react-native";
import { NativeMarkdown, type NativeCopyText } from "./markdown.js";
import { NativeHighlightedCode } from "./highlight-native.js";
import type { NativeChatTokens } from "./theme-native.js";
import { USER_BUBBLE_FACE } from "../theme.js";

/** Everything a rendered native item may need beyond itself. */
export interface NativeTranscriptItemContext {
  strings: ChatStrings;
  /** The resolved theme tokens (see `resolveNativeTheme`). */
  tokens: NativeChatTokens;
  /** Flip an item's collapse state (the renderer owns override state). */
  onToggle: (key: ItemKey) => void;
  /** R0 failed-send retry. */
  onRetry?: (item: UserMessageItem) => void;
  /** R10 prompt actions — the host owns what accept/decline DO. */
  onPromptAction?: (
    item: PromptItem,
    action: "accept" | "decline" | "dismiss" | { grantModeId: string },
  ) => void;
  /** R11 action slots (sign-in / retry affordances). */
  onErrorAction?: (item: ErrorItem) => void;
  /** R6: locator mounts resolved by `useTranscript` ("expired" = failed). */
  resolvedMounts: ReadonlyMap<ItemKey, ResolvedViewMount | "expired">;
  /**
   * guuey#3372: the expired locators `useTranscript` saw answered RETIRED. Optional: without it a
   * retired card keeps the expired face.
   */
  retiredMounts?: ReadonlySet<ItemKey>;
  /** R6: live phase reports wired back into the next plan. */
  onViewPhase: (key: ItemKey, phase: ViewHostPhase) => void;
  /**
   * guuey#204: a promoted-view reference chip was activated — the host
   * focuses/reveals its stage. Absent ⇒ the chip renders as a label.
   */
  onViewRef?: (item: ViewRefItem) => void;
  /**
   * guuey#2368: writes a code fence's text to the host's clipboard. Absent ⇒
   * fences draw no copy control (a host without a clipboard shows no dead
   * button). A rejected promise is a failed copy: the label stays "Copy".
   */
  onCopyText?: NativeCopyText;
}

/** The props every native item component takes — type a slot override with it. */
export interface NativeTranscriptItemProps<T> {
  item: T;
  ctx: NativeTranscriptItemContext;
}

type ItemProps<T> = NativeTranscriptItemProps<T>;

/** A collapse toggle + body pair with the RN accessibility plumbing. */
function Collapsible({
  itemKey,
  expanded,
  header,
  ctx,
  children,
}: {
  itemKey: ItemKey;
  expanded: boolean;
  header: ReactNode;
  ctx: NativeTranscriptItemContext;
  children: ReactNode;
}): ReactNode {
  const { tokens } = ctx;
  return (
    <View
      style={{
        backgroundColor: tokens.palette.surface,
        borderRadius: tokens.radius,
        paddingHorizontal: tokens.pad,
        paddingVertical: tokens.pad - 4,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => ctx.onToggle(itemKey)}
        style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
      >
        <View style={{ flexShrink: 1, flexDirection: "row", alignItems: "center", gap: 6 }}>
          {header}
        </View>
        <Text
          accessibilityElementsHidden
          style={{ color: tokens.palette.inkMuted, fontSize: tokens.fontSize - 3 }}
        >
          {expanded ? "▾" : "▸"}
        </Text>
      </Pressable>
      {expanded ? <View style={{ marginTop: 6, gap: 6 }}>{children}</View> : null}
    </View>
  );
}

function MutedText({ ctx, children }: { ctx: NativeTranscriptItemContext; children: ReactNode }): ReactNode {
  const { tokens } = ctx;
  return (
    <Text
      style={{
        color: tokens.palette.inkMuted,
        fontSize: tokens.fontSize - 2,
        fontFamily: tokens.fontFamily,
      }}
    >
      {children}
    </Text>
  );
}

// ─── R0 ────────────────────────────────────────────────────────────────────

/**
 * The words of an action turn (guuey#2031), one entry per tap: a label in the
 * typed bubble's quiet twin — the ink at 7% over the canvas, never the accent,
 * never an outline, never a control — read with a "you tapped" prefix; a
 * `null` entry is the continuation line in its position. The web kit's tap
 * mark is an SVG, and this tier ships no SVG dependency, so the native bubble
 * carries the label and its prefix without the mark.
 */
function NativeActionWords({ labels, ctx }: { labels: readonly (string | null)[]; ctx: NativeTranscriptItemContext }): ReactNode {
  const { tokens } = ctx;
  return labels.map((label, i) =>
    label === null ? (
      <Text key={i} style={{ color: tokens.palette.inkMuted, fontSize: tokens.fontSize - 2, fontFamily: tokens.fontFamily }}>
        {ctx.strings.directiveContinuation}
      </Text>
    ) : (
      <View
        key={i}
        accessible
        accessibilityLabel={`${ctx.strings.tappedLabelPrefix} ${label}`}
        style={{
          maxWidth: "82%",
          borderRadius: tokens.radius,
          borderBottomRightRadius: 4,
          paddingHorizontal: tokens.pad,
          paddingVertical: tokens.pad - 2,
          overflow: "hidden",
        }}
      >
        {/* The tint: the ink at 7% laid over the canvas (RN has no color-mix). */}
        <View
          style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: tokens.palette.ink, opacity: 0.07 }}
        />
        {/* The label is QUOTED, never rendered — whitespace preserved. */}
        <Text
          selectable
          style={{ color: tokens.palette.ink, fontSize: tokens.fontSize, fontFamily: tokens.fontFamily, fontWeight: "500" }}
        >
          {label}
        </Text>
      </View>
    ),
  );
}

/** The native Retry chip's least height, and its padding around the words' line. */
const RETRY_CHIP_MIN_HEIGHT = 32;
const RETRY_CHIP_PAD = 14;

function NativeSendFailed({ item, ctx }: ItemProps<UserMessageItem>): ReactNode {
  const { tokens } = ctx;
  if (item.state !== "failed") return null;
  // The row's words are two sizes under the body; their line and the chip
  // grow with the type scale, so a larger scale never clips the words.
  const retrySize = tokens.fontSize - 2;
  const retryLine = Math.round(retrySize * 1.4);
  const chipHeight = Math.max(RETRY_CHIP_MIN_HEIGHT, retryLine + RETRY_CHIP_PAD);
  return (
    <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
      {/* The tone lives on this line, never on the bubble above it (the reader's own words stay calm).
          guuey#2453: the retry tone draws the line in muted ink, a quiet notice; a fault keeps the error colour. Retry is a
          chip in both tones, the web chip's twin in the theme's chip face (tokens.chip): an action takes the cue, not
          the fault.
          The line shrinks and wraps; Retry keeps its size at the row's end, so a long reason never pushes it off a narrow screen.
          The row aligns to the top, and the line's top padding centres its first line on the chip, so Retry sits
          beside that line rather than mid-paragraph. */}
      <Text
        style={{
          flexShrink: 1,
          color: item.failureTone === "retry" ? tokens.palette.inkMuted : tokens.palette.error,
          fontSize: retrySize,
          lineHeight: retryLine,
          paddingTop: (chipHeight - retryLine) / 2,
        }}
      >
        {item.failureLine ?? ctx.strings.userCouldntSend}
      </Text>
      {item.retry ? (
        <Pressable
          accessibilityRole="button"
          style={({ pressed }) => ({
            flexShrink: 0,
            minHeight: chipHeight,
            justifyContent: "center",
            paddingHorizontal: 12,
            borderRadius: 6,
            backgroundColor: tokens.chip.fill,
            borderWidth: tokens.chip.edge === undefined ? 0 : 1,
            borderColor: tokens.chip.edge,
            opacity: pressed ? 0.85 : 1,
          })}
          onPress={() => ctx.onRetry?.(item)}
        >
          <Text style={{ color: tokens.chip.ink, fontSize: retrySize, lineHeight: retryLine, fontWeight: "600" }}>
            {ctx.strings.userRetry}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function NativeUserMessage({ item, ctx }: ItemProps<UserMessageItem>): ReactNode {
  const { tokens } = ctx;
  // guuey#2031: a labeled card-action row reads as what was tapped. An
  // unlabeled directive row keeps this tier's pre-existing verbatim bubble:
  // the native directive collapse is its own leg.
  if (item.directive && item.tapLabels !== undefined) {
    return (
      <View style={{ alignItems: "flex-end", gap: 4, opacity: item.state === "sending" || item.state === "waiting" ? 0.6 : 1 }}>
        <NativeActionWords labels={item.tapLabels} ctx={ctx} />
        <NativeSendFailed item={item} ctx={ctx} />
      </View>
    );
  }
  // guuey#2549: a turn sent without words draws its own quiet line, never an
  // empty bubble.
  if (item.inputKind !== undefined) {
    return (
      <View style={{ alignItems: "flex-end", gap: 4, opacity: item.state === "sending" || item.state === "waiting" ? 0.6 : 1 }}>
        <Text style={{ color: tokens.palette.inkMuted, fontSize: tokens.fontSize - 2, fontFamily: tokens.fontFamily }}>
          {ctx.strings.contextOnlyTurn}
        </Text>
        <NativeSendFailed item={item} ctx={ctx} />
      </View>
    );
  }
  // In flight is dimmed; not sent is hollow: the surface fill inside a 1 px
  // muted-ink border, the words in ink, at full opacity.
  const failed = item.state === "failed";
  return (
    <View style={{ alignItems: "flex-end", gap: 4, opacity: item.state === "sending" || item.state === "waiting" ? 0.6 : 1 }}>
      <View
        style={{
          maxWidth: "82%",
          backgroundColor: failed ? tokens.palette.surface : tokens.palette[USER_BUBBLE_FACE.fill],
          ...(failed ? { borderWidth: 1, borderColor: tokens.palette.inkMuted } : {}),
          borderRadius: tokens.radius,
          paddingHorizontal: tokens.pad,
          paddingVertical: tokens.pad - 2,
        }}
      >
        {/* User text is QUOTED, never rendered — whitespace preserved. */}
        <Text
          selectable
          style={{
            color: failed ? tokens.palette.ink : tokens.palette[USER_BUBBLE_FACE.ink],
            fontSize: tokens.fontSize,
            fontFamily: tokens.fontFamily,
          }}
        >
          {item.text}
        </Text>
      </View>
      <NativeSendFailed item={item} ctx={ctx} />
    </View>
  );
}

// ─── R0b ───────────────────────────────────────────────────────────────────

/** A card tap drawn before its turn is sent (guuey#2031): the action turn in the sending look. */
export function NativeTap({ item, ctx }: ItemProps<TapItem>): ReactNode {
  return (
    <View style={{ alignItems: "flex-end", gap: 4, opacity: 0.6 }}>
      <NativeActionWords labels={item.labels} ctx={ctx} />
    </View>
  );
}

// ─── R1 ────────────────────────────────────────────────────────────────────

export function NativeText({ item, ctx }: ItemProps<TextItem>): ReactNode {
  const { tokens } = ctx;
  const caret = item.streaming ? (
    <Text style={{ color: tokens.cue }}>{" ▍"}</Text>
  ) : undefined;
  if (item.tone === "interim") {
    // Interim narration: the status line's voice (NativeStatus), outside the answer's bubble.
    return (
      <View
        accessibilityLiveRegion={item.streaming ? "polite" : "none"}
        style={{ alignSelf: "flex-start", maxWidth: "92%", paddingHorizontal: tokens.pad, paddingVertical: 2, gap: 4 }}
      >
        {item.markdown ? (
          <NativeMarkdown text={item.text} color={tokens.palette.inkMuted} tokens={tokens} trailing={caret} onCopyText={ctx.onCopyText} />
        ) : (
          <MutedText ctx={ctx}>
            {item.text}
            {caret}
          </MutedText>
        )}
        {item.stopped ? <MutedText ctx={ctx}>{ctx.strings.stopped}</MutedText> : null}
      </View>
    );
  }
  return (
    <View
      accessibilityLiveRegion={item.streaming ? "polite" : "none"}
      style={{
        alignSelf: "flex-start",
        maxWidth: "92%",
        backgroundColor: tokens.palette.surface,
        borderRadius: tokens.radius,
        paddingHorizontal: tokens.pad,
        paddingVertical: tokens.pad - 2,
        gap: 4,
      }}
    >
      {item.markdown ? (
        <NativeMarkdown text={item.text} color={tokens.palette.ink} tokens={tokens} trailing={caret} onCopyText={ctx.onCopyText} />
      ) : (
        <Text style={{ color: tokens.palette.ink, fontSize: tokens.fontSize, fontFamily: tokens.fontFamily }}>
          {item.text}
          {caret}
        </Text>
      )}
      {item.stopped ? <MutedText ctx={ctx}>{ctx.strings.stopped}</MutedText> : null}
    </View>
  );
}

// ─── R2 ────────────────────────────────────────────────────────────────────

export function NativeReasoning({ item, ctx }: ItemProps<ReasoningItem>): ReactNode {
  return (
    <Collapsible itemKey={item.key} expanded={item.expanded} ctx={ctx} header={<MutedText ctx={ctx}>{item.label}</MutedText>}>
      <MutedText ctx={ctx}>{item.text}</MutedText>
    </Collapsible>
  );
}

// ─── R5 ────────────────────────────────────────────────────────────────────

export function NativeDataResult({ item, ctx }: ItemProps<DataResultItem>): ReactNode {
  const { tokens } = ctx;
  // guuey#2367/#2368: a cut, non-giant result opens to its whole text in place
  // (the web twin's Show all). `full` is additive and optional (N−1): absent,
  // this renders `preview` exactly as before.
  const [showAll, setShowAll] = useState(false);
  const bytes = ctx.strings.bytes(item.byteCount);
  if (item.state === "empty") return <MutedText ctx={ctx}>{ctx.strings.noOutput}</MutedText>;
  const shown = showAll && item.full !== undefined ? item.full : item.preview;
  if (shown === null) return <MutedText ctx={ctx}>{bytes}</MutedText>;
  return (
    <View style={{ gap: 4 }}>
      {/* guuey#2368 — R5's scroll-cap projected to a fixed clamp (native has no
          rem). A SCROLL box, like the web twin's capped <pre>: the old
          overflow:"hidden" View clipped every preview past ~220pt with no way
          to read the rest. nestedScrollEnabled lets it scroll inside the
          transcript's own list on Android. */}
      <ScrollView
        nestedScrollEnabled
        style={{
          maxHeight: 220,
          backgroundColor: tokens.palette.canvasMuted,
          borderRadius: tokens.radius,
        }}
        contentContainerStyle={{ padding: tokens.pad - 4 }}
      >
        <NativeHighlightedCode
          code={shown}
          lang={item.lang}
          color={tokens.palette.ink}
          fontSize={tokens.fontSize - 3}
          tokens={tokens}
        />
      </ScrollView>
      {item.showBytes || item.full !== undefined ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          {item.showBytes ? <MutedText ctx={ctx}>{bytes}</MutedText> : null}
          {item.full !== undefined ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: showAll }}
              onPress={() => setShowAll((v) => !v)}
            >
              {/* link, not accent: the text-safe token (accent reads 1.05:1 on the light GUUEY fence). */}
              <Text
                style={{
                  color: tokens.palette.link ?? tokens.palette.ink,
                  fontSize: tokens.fontSize - 2,
                  fontFamily: tokens.fontFamily,
                  fontWeight: "600",
                }}
              >
                {showAll ? ctx.strings.showLess : ctx.strings.showAll}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

// ─── R3 ────────────────────────────────────────────────────────────────────

const TOOL_GLYPH: Record<ToolItem["state"], string> = {
  running: "◌",
  done: "✓",
  failed: "✕",
  orphaned: "–",
};

export function NativeTool({ item, ctx }: ItemProps<ToolItem>): ReactNode {
  // R4's display-bearing rule: in calm this call's line lives in its view
  // row's chrome ("via {tool}") — rendering it here too would double it.
  if (item.attribution) return null;
  const { tokens } = ctx;
  const failed = item.state === "failed";
  const header = (
    <>
      <Text style={{ color: failed ? tokens.palette.error : tokens.palette.inkMuted, fontSize: tokens.fontSize - 2 }}>
        {TOOL_GLYPH[item.state]}
      </Text>
      <Text
        style={{
          color: failed ? tokens.palette.error : tokens.palette.inkMuted,
          fontSize: tokens.fontSize - 2,
          fontFamily: tokens.fontFamily,
          flexShrink: 1,
        }}
      >
        {item.title}
        {item.state === "orphaned" && item.reloadedWithoutResult !== true ? ` — ${ctx.strings.toolDidntFinish}` : ""}
      </Text>
    </>
  );
  const expandable = item.argsPreview !== null || item.result !== null || item.refusal !== null;
  if (!expandable) {
    return <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: ctx.tokens.pad }}>{header}</View>;
  }
  return (
    <Collapsible itemKey={item.key} expanded={item.expanded} ctx={ctx} header={header}>
      {item.argsPreview !== null ? (
        <Text style={{ color: tokens.palette.inkMuted, fontSize: tokens.fontSize - 3, fontFamily: tokens.monoFontFamily }}>
          {item.argsPreview}
        </Text>
      ) : null}
      {item.result !== null ? <NativeDataResult item={item.result} ctx={ctx} /> : null}
      {item.refusal !== null ? <NativeRenderRefusal refusal={item.refusal} ctx={ctx} /> : null}
    </Collapsible>
  );
}

/** guuey#836 — the pre-generation refusal face (see the web twin `DefaultRenderRefusal`). */
export function NativeRenderRefusal({
  refusal,
  ctx,
}: {
  refusal: PreGenerationRefusal;
  ctx: ItemProps<ToolItem>["ctx"];
}): ReactNode {
  const { tokens } = ctx;
  return (
    <View accessibilityRole="text" style={{ gap: 4, paddingVertical: 4 }}>
      <Text style={{ color: tokens.palette.error, fontSize: tokens.fontSize - 2, fontFamily: tokens.fontFamily }}>
        {ctx.strings.renderRefused}
        {"  "}
        <Text style={{ fontFamily: tokens.monoFontFamily, fontSize: tokens.fontSize - 3 }}>{refusal.code}</Text>
      </Text>
      <Text style={{ color: tokens.palette.ink, fontSize: tokens.fontSize - 1, fontFamily: tokens.fontFamily }}>{refusal.message}</Text>
      <Text style={{ color: tokens.palette.ink, fontSize: tokens.fontSize - 1, fontFamily: tokens.fontFamily }}>{refusal.fix}</Text>
      <Text style={{ color: tokens.palette.inkMuted, fontSize: tokens.fontSize - 3, fontFamily: tokens.fontFamily }}>
        {ctx.strings.renderRefusedRetry(refusal.retry)}
      </Text>
    </View>
  );
}

// ─── R4 ────────────────────────────────────────────────────────────────────

export function NativeToolGroup({ item, ctx }: ItemProps<ToolGroupItem>): ReactNode {
  const { tokens } = ctx;
  return (
    <Collapsible
      itemKey={item.key}
      expanded={item.expanded}
      ctx={ctx}
      header={
        <>
          <MutedText ctx={ctx}>{item.label}</MutedText>
          {item.failureBadge !== null ? (
            <Text style={{ color: tokens.palette.error, fontSize: tokens.fontSize - 3 }}>{item.failureBadge}</Text>
          ) : null}
        </>
      }
    >
      {item.tools.map((tool) => (
        <NativeTool key={tool.key} item={tool} ctx={ctx} />
      ))}
    </Collapsible>
  );
}

// ─── R6 — the documented native default-gap ────────────────────────────────

export function NativeView({ item, ctx }: ItemProps<ViewMountItem>): ReactNode {
  const { tokens } = ctx;
  // The kit's native tier ships without a WebView dependency, so there is
  // no default mount host — the `view` slot is a REQUIRED override on
  // native (labeled here, never blank; portal's card machinery is the
  // reference override). The expired/labeled states still render honestly.
  // guuey#3372: a retired card's one fixed face, whatever its phase.
  const label =
    ctx.retiredMounts?.has(item.key) === true
      ? ctx.strings.viewRetired
      : item.phase === "expired"
        ? ctx.strings.viewExpired
        : (item.label ?? ctx.strings.viewSandboxUnavailable);
  return (
    <View
      accessibilityRole="summary"
      style={{
        backgroundColor: tokens.palette.canvasMuted,
        borderRadius: tokens.radius,
        padding: tokens.pad,
        gap: 4,
      }}
    >
      <MutedText ctx={ctx}>{label}</MutedText>
      {item.attribution !== null ? <MutedText ctx={ctx}>{item.attribution}</MutedText> : null}
    </View>
  );
}

/**
 * guuey#204: the "promote and reference" chip — a Pressable when the host
 * wires `onViewRef`, a plain labeled row otherwise. Never a second mount.
 */
export function NativeViewRef({ item, ctx }: ItemProps<ViewRefItem>): ReactNode {
  const { tokens } = ctx;
  const chipStyle = {
    alignSelf: "flex-start" as const,
    backgroundColor: tokens.palette.surface,
    borderRadius: 999,
    paddingHorizontal: tokens.pad,
    paddingVertical: 6,
  };
  if (ctx.onViewRef === undefined) {
    return (
      <View accessibilityRole="text" style={chipStyle}>
        <MutedText ctx={ctx}>{item.label}</MutedText>
      </View>
    );
  }
  const onViewRef = ctx.onViewRef;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={item.label}
      onPress={() => onViewRef(item)}
      style={chipStyle}
    >
      <MutedText ctx={ctx}>{item.label}</MutedText>
    </Pressable>
  );
}

// ─── R7 ────────────────────────────────────────────────────────────────────

/** The note a chip carries for media the kit will not show inline (null for a plain attachment). */
function chipNote(reason: MediaChipReason, strings: ChatStrings): string | null {
  switch (reason) {
    case "attachment":
      return null;
    case "oversized":
      return strings.mediaOversized;
    case "refused-type":
    case "unsupported":
      return strings.mediaRefused;
  }
}

/** The tallest an inline image draws, in pt: the web's 20rem cap. */
const IMAGE_CAP = 320;
/** The placeholder's height while the image's own size is not yet known. */
const IMAGE_PLACEHOLDER = 220;

/**
 * An inline image sized to the image, as on the web: never wider than the
 * column or than the image itself, never taller than the cap, at the
 * image's own aspect, so nothing is letterboxed. Until the image reports its
 * size it holds a muted placeholder box.
 */
function NativeMediaImage({ src, label, tokens }: { src: string; label: string; tokens: NativeChatTokens }): ReactNode {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const known = size !== null && size.width > 0 && size.height > 0 ? size : null;
  const sized =
    known === null
      ? { width: "100%" as const, height: IMAGE_PLACEHOLDER, backgroundColor: tokens.palette.canvasMuted }
      : known.height >= known.width
        ? // Tall: the height leads, so the cap holds and the width follows the aspect.
          { height: Math.min(IMAGE_CAP, known.height), aspectRatio: known.width / known.height, maxWidth: "100%" as const }
        : // Wide: the width leads, up to the column and the image's own width.
          { width: "100%" as const, maxWidth: known.width, aspectRatio: known.width / known.height, maxHeight: IMAGE_CAP };
  return (
    <Image
      accessibilityLabel={label}
      source={{ uri: src }}
      resizeMode="contain"
      onLoad={(e) => setSize({ width: e.nativeEvent.source.width, height: e.nativeEvent.source.height })}
      style={{ alignSelf: "flex-start", borderRadius: tokens.radius, ...sized }}
    />
  );
}

/**
 * R7. What loads was decided by the plan (`item.display`, guuey#2369): only
 * `data:`, `blob:` and media-origin images reach `<Image>`; any other https
 * URL is a chip whose action opens it — never fetched on render. Audio is a
 * chip here (RN has no default audio element).
 */
export function NativeMedia({ item, ctx }: ItemProps<MediaItem>): ReactNode {
  const { tokens } = ctx;
  const display = item.display;
  if (display.kind === "image") {
    return <NativeMediaImage src={display.src} label={item.name ?? ""} tokens={tokens} />;
  }
  const label = item.name ?? item.media;
  const chipStyle = {
    alignSelf: "flex-start" as const,
    backgroundColor: tokens.palette.canvasMuted,
    borderRadius: tokens.radius,
    paddingHorizontal: tokens.pad,
    paddingVertical: 4,
  };
  if (display.kind === "link") {
    const url = display.url;
    return (
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={`${label} · ${ctx.strings.mediaOpenLink}`}
        onPress={() => {
          Linking.openURL(url).catch((cause: Error) => {
            console.warn("guuey-chat: could not open the media link", cause);
          });
        }}
        style={chipStyle}
      >
        <Text style={{ fontSize: tokens.fontSize - 2, fontFamily: tokens.fontFamily }}>
          <Text style={{ color: tokens.palette.inkMuted }}>{label} </Text>
          <Text style={{ color: tokens.palette.link ?? tokens.palette.ink, textDecorationLine: "underline" }}>
            {ctx.strings.mediaOpenLink}
          </Text>
        </Text>
      </Pressable>
    );
  }
  // A plain chip: files, documents, audio, and media refused inline.
  const note = display.kind === "chip" ? chipNote(display.reason, ctx.strings) : null;
  return (
    <View style={chipStyle}>
      <MutedText ctx={ctx}>{note !== null ? `${label} · ${note}` : label}</MutedText>
    </View>
  );
}

// ─── R8 ────────────────────────────────────────────────────────────────────

export function NativeCode({ item, ctx }: ItemProps<CodeItem>): ReactNode {
  const { tokens } = ctx;
  return (
    <View style={{ backgroundColor: tokens.palette.canvasMuted, borderRadius: tokens.radius, padding: tokens.pad - 2, gap: 4 }}>
      <MutedText ctx={ctx}>{item.language}</MutedText>
      <Text style={{ color: tokens.palette.ink, fontSize: tokens.fontSize - 3, fontFamily: tokens.monoFontFamily }}>
        {item.code}
      </Text>
    </View>
  );
}

// ─── R9 ────────────────────────────────────────────────────────────────────

/** Citation links navigate only to http(s) targets. */
function safeCitationUrl(url: string | null): string | null {
  return url !== null && /^https?:\/\//i.test(url) ? url : null;
}

export function NativeCitations({ item, ctx }: ItemProps<CitationsItem>): ReactNode {
  const { tokens } = ctx;
  return (
    <Collapsible itemKey={item.key} expanded={item.expanded} ctx={ctx} header={<MutedText ctx={ctx}>{item.label}</MutedText>}>
      {item.sources.map((source, i) => {
        const url = safeCitationUrl(source.url);
        const label = source.title ?? source.url ?? "";
        if (url === null) return <MutedText key={i} ctx={ctx}>{label}</MutedText>;
        return (
          <Pressable
            key={i}
            accessibilityRole="link"
            onPress={() => {
              void Linking.openURL(url).catch(() => {});
            }}
          >
            <Text style={{ color: tokens.palette.accent, fontSize: tokens.fontSize - 2, textDecorationLine: "underline" }}>
              {label}
            </Text>
          </Pressable>
        );
      })}
    </Collapsible>
  );
}

// ─── R10 ───────────────────────────────────────────────────────────────────

export function NativePrompt({ item, ctx }: ItemProps<PromptItem>): ReactNode {
  const { tokens } = ctx;
  if (item.promptKind === "hitl") {
    const s = ctx.strings;
    // guuey#1860: an ask nothing in this chat can answer is information, not a
    // control: the ask and one line, no buttons, no dismissal.
    // guuey#2302: the choices as plain text, the waiting line only while
    // pending, and the same polite live region as the answerable card.
    if (item.answer === "none") {
      const choices = item.ask.choices ?? [];
      return (
        <View
          accessible
          accessibilityLiveRegion="polite"
          style={{ borderRadius: tokens.radius, padding: tokens.pad, gap: 8, overflow: "hidden" }}
        >
          {/* The web card's quiet ground (a 5% ink mix, guuey#2302): React Native
              has no color-mix, so the ink lies under the content at 5%. Any
              palette string works, and it is not the answerable card's surface. */}
          <View
            pointerEvents="none"
            testID="prompt-info-ground"
            style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, backgroundColor: tokens.palette.ink, opacity: 0.05 }}
          />
          {item.message !== null && (
            <Text style={{ color: tokens.palette.ink, fontSize: tokens.fontSize, fontFamily: tokens.fontFamily }}>
              {item.message}
            </Text>
          )}
          {choices.map((choice) => (
            <Text
              key={choice.id}
              style={{ color: tokens.palette.ink, fontSize: tokens.fontSize, fontFamily: tokens.fontFamily }}
            >
              {`\u2022 ${choice.label}`}
            </Text>
          ))}
          {item.state === "pending" && <MutedText ctx={ctx}>{s.promptNoAnswerChannel}</MutedText>}
        </View>
      );
    }
    if (item.state === "resolved" || item.state === "declined") {
      return (
        <MutedText ctx={ctx}>
          {item.state === "resolved"
            ? item.chosenModeLabel !== null
              ? item.oauth !== null
                ? s.promptOAuthSent(item.chosenModeLabel)
                : s.promptAnsweredWith(item.chosenModeLabel)
              : s.promptAccept
            : s.promptDeclinedRecord}
        </MutedText>
      );
    }
    // `cancelled` = guuey's re-askable dismissal: a record row that reopens
    // to the actions on toggle (silverprotocol#16 ruling).
    const answerable = item.state === "pending" || (item.state === "cancelled" && item.expanded);
    return (
      <View
        accessibilityLiveRegion="polite"
        accessible
        style={{ backgroundColor: tokens.palette.surface, borderRadius: tokens.radius, padding: tokens.pad, gap: 8 }}
      >
        {item.state === "cancelled" && (
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: item.expanded }} onPress={() => ctx.onToggle(item.key)}>
            <Text style={{ color: tokens.palette.inkMuted, fontSize: tokens.fontSize }}>{s.promptDismissed}</Text>
          </Pressable>
        )}
        {answerable && (
          <>
            {item.message !== null && (
              <Text style={{ color: tokens.palette.ink, fontSize: tokens.fontSize, fontFamily: tokens.fontFamily }}>
                {item.message}
              </Text>
            )}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
              {item.grantModes.length === 0 ? (
                <Pressable accessibilityRole="button" onPress={() => ctx.onPromptAction?.(item, "accept")}>
                  <Text style={{ color: tokens.palette.accent, fontWeight: "700", fontSize: tokens.fontSize }}>
                    {s.promptAccept}
                  </Text>
                </Pressable>
              ) : (
                item.grantModes.map((mode) => (
                  <Pressable
                    key={mode.id}
                    accessibilityRole="button"
                    accessibilityHint={mode.description}
                    onPress={() => ctx.onPromptAction?.(item, { grantModeId: mode.id })}
                  >
                    <Text style={{ color: tokens.palette.accent, fontWeight: "700", fontSize: tokens.fontSize }}>
                      {mode.label ?? mode.id}
                    </Text>
                  </Pressable>
                ))
              )}
              {/* The OAuth arm has no durable deny — "Not now" dismisses
                  (nothing written; the ask re-emits next turn). */}
              {item.oauth !== null ? (
                <Pressable accessibilityRole="button" onPress={() => ctx.onPromptAction?.(item, "dismiss")}>
                  <Text style={{ color: tokens.palette.inkMuted, fontSize: tokens.fontSize }}>{s.promptNotNow}</Text>
                </Pressable>
              ) : (
                <Pressable accessibilityRole="button" onPress={() => ctx.onPromptAction?.(item, "decline")}>
                  <Text style={{ color: tokens.palette.inkMuted, fontSize: tokens.fontSize }}>{s.promptDecline}</Text>
                </Pressable>
              )}
            </View>
          </>
        )}
      </View>
    );
  }
  if (item.state !== "pending") {
    return (
      <MutedText ctx={ctx}>
        {item.promptKind}: {item.state}
      </MutedText>
    );
  }
  return (
    <View
      // RN has no document focus to move; the live region announces the ask
      // (the web kit's focus contract, restated over the platform).
      accessibilityLiveRegion="polite"
      accessible
      style={{ backgroundColor: tokens.palette.surface, borderRadius: tokens.radius, padding: tokens.pad, gap: 8 }}
    >
      <Text style={{ color: tokens.palette.ink, fontSize: tokens.fontSize, fontFamily: tokens.fontFamily }}>
        {`Link your account to ${item.appId}`}
      </Text>
      <View style={{ flexDirection: "row", gap: 12 }}>
        <Pressable accessibilityRole="button" onPress={() => ctx.onPromptAction?.(item, "accept")}>
          <Text style={{ color: tokens.palette.accent, fontWeight: "700", fontSize: tokens.fontSize }}>Allow</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={() => ctx.onPromptAction?.(item, "decline")}>
          <Text style={{ color: tokens.palette.inkMuted, fontSize: tokens.fontSize }}>Decline</Text>
        </Pressable>
      </View>
    </View>
  );
}

// ─── R16 ──────────────────────────────────────────────────────────────────

/** The notice row (spec draft.2) — labeled, non-conversational, never agent-voiced. */
export function NativeNotice({ item, ctx }: ItemProps<NoticeItem>): ReactNode {
  const { tokens } = ctx;
  return (
    <View accessible accessibilityRole="text" style={{ paddingVertical: 4 }}>
      <Text style={{ color: tokens.palette.inkMuted, fontSize: tokens.fontSize - 2 }}>
        {ctx.strings.noticeLabel}
        {item.sourceLabel !== null ? ` · ${item.sourceLabel}` : ""}
        {item.text !== "" ? ` — ${item.text}` : ""}
      </Text>
    </View>
  );
}

// ─── R11 ───────────────────────────────────────────────────────────────────

export function NativeError({ item, ctx }: ItemProps<ErrorItem>): ReactNode {
  const { tokens } = ctx;
  return (
    <View
      accessibilityLiveRegion="assertive"
      accessible
      style={{
        backgroundColor: tokens.palette.surface,
        borderLeftWidth: 3,
        // guuey#2453: the retry tone is the plain surface with a neutral rule;
        // the in-place Retry is its only cue.
        borderLeftColor: item.tone === "retry" ? tokens.palette.canvasMuted : tokens.palette.error,
        borderRadius: tokens.radius,
        padding: tokens.pad,
        gap: 6,
      }}
    >
      <Text style={{ color: tokens.palette.ink, fontSize: tokens.fontSize - 1, fontFamily: tokens.fontFamily }}>
        {item.copy}
      </Text>
      {ctx.onErrorAction !== undefined && (item.family === "transient" || item.family === "auth") ? (
        <Pressable accessibilityRole="button" onPress={() => ctx.onErrorAction?.(item)}>
          <Text style={{ color: tokens.palette.accent, fontSize: tokens.fontSize - 1, fontWeight: "600" }}>
            {item.family === "auth" ? ctx.strings.errorAuth : ctx.strings.userRetry}
          </Text>
        </Pressable>
      ) : null}
      {item.verbatim !== null ? (
        <Text style={{ color: tokens.palette.inkMuted, fontSize: tokens.fontSize - 3, fontFamily: tokens.monoFontFamily }}>
          {item.verbatim}
        </Text>
      ) : null}
    </View>
  );
}

// ─── guuey#2355 ────────────────────────────────────────────────────────────

export interface NativeThreadClosedBannerProps {
  closed: ThreadClosedNotice;
  strings: ChatStrings;
  tokens: NativeChatTokens;
  /** Opens a new conversation; the control is drawn only when given. */
  onStartNewConversation?: () => void;
}

/**
 * The agent ended this conversation: the banner with the agent's own message
 * as plain text (never markdown) and, when the host wires it, the control
 * that opens a new conversation. The host's own composer reads the same
 * closure (`useAgentInvoke`'s `threadClosed`) to hold itself.
 */
export function NativeThreadClosedBanner({
  closed,
  strings,
  tokens,
  onStartNewConversation,
}: NativeThreadClosedBannerProps): ReactNode {
  return (
    <View
      accessible
      accessibilityRole="summary"
      accessibilityLiveRegion="polite"
      style={{
        backgroundColor: tokens.palette.surface,
        borderRadius: tokens.radius,
        padding: tokens.pad,
        gap: 6,
      }}
    >
      <Text style={{ color: tokens.palette.ink, fontSize: tokens.fontSize - 1, fontWeight: "600", fontFamily: tokens.fontFamily }}>
        {strings.threadClosedTitle}
      </Text>
      <Text style={{ color: tokens.palette.ink, fontSize: tokens.fontSize - 1, fontFamily: tokens.fontFamily }}>
        {closed.message}
      </Text>
      {onStartNewConversation !== undefined ? (
        <Pressable accessibilityRole="button" onPress={onStartNewConversation}>
          <Text style={{ color: tokens.palette.accent, fontSize: tokens.fontSize - 1, fontWeight: "600" }}>
            {strings.threadClosedStartNew}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

// ─── R13 / R14 / R15 ───────────────────────────────────────────────────────

export function NativeHistoryBoundary({ item, ctx }: ItemProps<HistoryBoundaryItem>): ReactNode {
  return (
    <View accessibilityLiveRegion="polite" style={{ alignItems: "center", paddingVertical: 4 }}>
      <MutedText ctx={ctx}>{item.label}</MutedText>
    </View>
  );
}

export function NativeCompaction({ item, ctx }: ItemProps<CompactionItem>): ReactNode {
  return (
    <View style={{ alignItems: "center", paddingVertical: 4 }}>
      <MutedText ctx={ctx}>{item.label}</MutedText>
    </View>
  );
}

export function NativeUnknown({ item, ctx }: ItemProps<UnknownItem>): ReactNode {
  return (
    <Collapsible
      itemKey={item.key}
      expanded={item.expanded}
      ctx={ctx}
      header={
        <MutedText ctx={ctx}>
          {item.label} ({item.typeName})
        </MutedText>
      }
    >
      {item.raw !== null ? (
        <Text style={{ color: ctx.tokens.palette.inkMuted, fontSize: ctx.tokens.fontSize - 3, fontFamily: ctx.tokens.monoFontFamily }}>
          {JSON.stringify(item.raw, null, 2)}
        </Text>
      ) : (
        <MutedText ctx={ctx}>{ctx.strings.bytes(item.byteSize)}</MutedText>
      )}
    </Collapsible>
  );
}

// ─── R12 / §4 ──────────────────────────────────────────────────────────────

export function NativeStatus({ item, ctx }: ItemProps<StatusLineItem>): ReactNode {
  const { tokens } = ctx;
  return (
    <View
      accessibilityLiveRegion="polite"
      accessible
      // guuey#2608: a ticking countdown is read once per attempt (the stable line).
      {...(item.announce !== undefined ? { accessibilityLabel: item.announce } : {})}
      style={{ paddingHorizontal: tokens.pad, paddingVertical: 2 }}
    >
      <MutedText ctx={ctx}>
        {item.copy}
        {item.detail !== null ? ` · ${item.detail}` : ""}
      </MutedText>
    </View>
  );
}

// ─── The component map ─────────────────────────────────────────────────────

/** One component per §3 override slot — the native mirror of the web map. */
export interface NativeTranscriptComponents {
  userMessage: ComponentType<ItemProps<UserMessageItem>>;
  /** R0b (guuey#2031): a card tap drawn before its turn is sent. */
  tap: ComponentType<ItemProps<TapItem>>;
  text: ComponentType<ItemProps<TextItem>>;
  reasoning: ComponentType<ItemProps<ReasoningItem>>;
  tool: ComponentType<ItemProps<ToolItem>>;
  toolGroup: ComponentType<ItemProps<ToolGroupItem>>;
  dataResult: ComponentType<ItemProps<DataResultItem>>;
  view: ComponentType<ItemProps<ViewMountItem>>;
  viewRef: ComponentType<ItemProps<ViewRefItem>>;
  media: ComponentType<ItemProps<MediaItem>>;
  code: ComponentType<ItemProps<CodeItem>>;
  citations: ComponentType<ItemProps<CitationsItem>>;
  prompt: ComponentType<ItemProps<PromptItem>>;
  notice: ComponentType<ItemProps<NoticeItem>>;
  error: ComponentType<ItemProps<ErrorItem>>;
  history: ComponentType<ItemProps<HistoryBoundaryItem>>;
  compaction: ComponentType<ItemProps<CompactionItem>>;
  unknown: ComponentType<ItemProps<UnknownItem>>;
  status: ComponentType<ItemProps<StatusLineItem>>;
}

export const nativeTranscriptComponents: NativeTranscriptComponents = {
  userMessage: NativeUserMessage,
  tap: NativeTap,
  text: NativeText,
  reasoning: NativeReasoning,
  tool: NativeTool,
  toolGroup: NativeToolGroup,
  dataResult: NativeDataResult,
  view: NativeView,
  viewRef: NativeViewRef,
  media: NativeMedia,
  code: NativeCode,
  citations: NativeCitations,
  prompt: NativePrompt,
  notice: NativeNotice,
  error: NativeError,
  history: NativeHistoryBoundary,
  compaction: NativeCompaction,
  unknown: NativeUnknown,
  status: NativeStatus,
};

/** Dispatch one display item through the (possibly overridden) map. */
export function renderNativeItem(
  item: DisplayItem,
  components: NativeTranscriptComponents,
  ctx: NativeTranscriptItemContext,
): ReactNode {
  switch (item.kind) {
    case "user": {
      const C = components.userMessage;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "tap": {
      const C = components.tap;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "text": {
      const C = components.text;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "reasoning": {
      const C = components.reasoning;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "tool": {
      const C = components.tool;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "tool-group": {
      const C = components.toolGroup;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "data-result": {
      const C = components.dataResult;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "view": {
      const C = components.view;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "viewRef": {
      const C = components.viewRef;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "media": {
      const C = components.media;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "code": {
      const C = components.code;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "citations": {
      const C = components.citations;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "prompt": {
      const C = components.prompt;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "notice": {
      const C = components.notice;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "error": {
      const C = components.error;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "history-boundary": {
      const C = components.history;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "compaction": {
      const C = components.compaction;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
    case "unknown": {
      const C = components.unknown;
      return <C key={item.key} item={item} ctx={ctx} />;
    }
  }
}
