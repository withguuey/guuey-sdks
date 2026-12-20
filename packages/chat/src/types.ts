/**
 * The headless view-model's public types (wave-3a design §7, guuey#135).
 *
 * Everything here is DATA — no clocks, no DOM, no React. `planTranscript`
 * (see `plan.ts`) is a pure function of these inputs; the renderers (React in
 * 3b, RN in 3c) are thin walks of its output.
 *
 * Category vocabulary is ADOPTED from AgJSON (`@silverprotocol/core` owns
 * it — the spec's "adopt, never invent" invariant): the matrix rows R0–R15
 * map onto the fold's real block types plus `invokeTurn`'s turn-level
 * events. A category this UI needs but AgJSON cannot express is an upstream
 * silverprotocol change, never a guuey-side extension.
 */
import type { HitlAnswerChannel } from "./hitl.js";
import type {
  AgGrantMode,
  AgNoticeSource,
  AgPausedAsk,
  AgReduceResult,
  AgSource,
  JsonValue,
} from "@silverprotocol/core";
import type {
  AgentInvokeStatus,
  HistoryCard,
  HistoryToolCall,
  HistoryToolResult,
  InputKind,
  SendState,
} from "@guuey/agent-client";
import type {
  TapLabels,
  ViewCspDiagnosis,
  ViewHostPhase,
  ViewMount,
  ViewMountChannel,
  ViewToolData,
  PreGenerationRefusal } from "@guuey/mcp-apps-host";
import type { AuthRequired, OAuthAuthorizeAsk } from "./oauth.js";
import type { MediaDisplay } from "./media.js";
import type { A2uiDegradeCounts, A2uiFieldSpec, A2uiInvalidReason, A2uiJsonObject, A2uiNode } from "./a2ui/schema.js";

/**
 * One settled entry of the flat conversation transcript — structurally
 * compatible with the hook's `AgentMessage`, plus the optional
 * `clientMessageId` the R0 send-lifecycle join needs (the 3b live assembler
 * threads it through; a history user row carries it when the read plane
 * serves it, and older callers simply omit it).
 *
 * `role: "notice"` (spec draft.2, silverprotocol#16) is a host/adapter/
 * framework-injected session annotation — a PEER of user/assistant rows,
 * never assistant content. `noticeSource` is its provenance label (R16).
 */
export interface TranscriptMessage {
  role: "user" | "assistant" | "notice";
  text: string;
  /** Present on live-sent user turns, and on history user rows whose read served it — the `sendStates` join key (R0). */
  clientMessageId?: string;
  /** R16 provenance — meaningful only when `role === "notice"`. */
  noticeSource?: AgNoticeSource;
  /**
   * Present on the `role: "notice"` row that stands in a failed turn's place
   * after a reload (the read plane's `failure`, carried by
   * `@guuey/agent-client`): its code, or null on a row stored before codes were
   * persisted. The planner words the notice with the live error's copy for
   * that code and shows it whatever the notice policy. Absent on every other row.
   */
  failure?: { code: string | null };
  /**
   * INTERIM narration beside a rehydrated assistant row's answer (the read
   * plane's split, `@guuey/agent-client` `AgentMessage.narration`). Planned
   * as `tone: "interim"` text before the answer, the status line the live
   * transcript draws. The stored order between narration and answer is not
   * on this wire, so narration comes first. Absent on live rows.
   */
  narration?: readonly string[];
  /**
   * Read-plane transcript `seq` on history-rehydrated rows (guuey#423) —
   * the interleave key that lets persisted cards render at their TRUE
   * positions instead of the R13 tail. Live turns carry none.
   */
  seq?: number;
  /**
   * How many AGENT TURNS had already arrived when this user row was
   * appended — the live interleave key (guuey#1333). Assembler-stamped,
   * `role: "user"` only.
   *
   * ## Why a new field was unavoidable
   *
   * In a fully LIVE session the transcript is assembled from two DISJOINT
   * lists: `messages` holds the user rows, the fold (`result`) holds the
   * agent turns — the wire sends no user message into the fold (three real
   * captures: 3/0, 1/0, 6/0 assistant/user). With no shared member, the
   * planner had nothing to interleave on and paired the two lists BY ARRAY
   * INDEX, so any count mismatch mis-paired the whole transcript: an answer
   * rendered under whichever question happened to share its index. Two
   * ordinary things create that mismatch — an unprompted welcome card (a
   * turn with no user row) and a card chip click (an action drained by
   * `ggui_consume`, agent-facing by design, so no user row is ever sent).
   *
   * Four existing candidates were excluded from source before adding this:
   * `seq` is history-only ("Live turns carry none", above); `clientMessageId`
   * is an opaque `randomUUID()`/`generateId()` join key, not a sequence;
   * `turnId` lives on the RESULT plane and orders the agent side only —
   * and `@guuey/agent-client` tracks no turn id at all; and the fold's own
   * user rows exist only on the rehydrated path.
   *
   * ## Contract
   *
   * OPTIONAL by design. An assembler that does not stamp it leaves the
   * planner on its previous index pairing — identical output, no crash —
   * which is what keeps a NEW `@guuey/chat` working against an OLD
   * `@guuey/agent-client` across the npm boundary (the cohort is lockstep
   * but an external host upgrades on its own schedule). `plan.interleave`
   * covers that fallback as a named case, not an implicit else.
   */
  precedingTurnCount?: number;
  /**
   * On a card-action user row (guuey#2031): the tapped controls' own words,
   * one entry per tap the row stands for (`null` for a tap with none) —
   * `@guuey/agent-client`'s `AgentMessage.tapLabels`, live or rehydrated. Read
   * through the reader contract (`readTapLabels`) and honored only on a forwarded
   * view-directive row, so typed text can never show a label. Optional by
   * design: absent, the row draws its continuation line, as before.
   */
  tapLabels?: TapLabels;
  /**
   * On a user row sent without words (guuey#2549): where its content rode,
   * with `text` `""` (`@guuey/agent-client`'s `AgentMessage.inputKind`, live
   * or rehydrated). Optional by design: absent, the row draws as before.
   */
  inputKind?: InputKind;
}

/**
 * A card tap drawn before its turn is sent (guuey#2031): the tap ledger's
 * entry, keyed by the id its send will carry as `clientMessageId`. The
 * planner draws it as a {@link TapItem} until a message with that id exists.
 */
export interface PendingTap {
  id: string;
  labels: TapLabels;
}

/**
 * A pending/resolved account-LINK invite (R10) — the turn-level
 * `profile-link` event lifted into renderable state. The assembler (3b)
 * accumulates these from `invokeTurn` events; `id` is assembler-chosen and
 * stable for the ask's lifetime. (Consent is NOT a profile arm any more:
 * since guuey#207 the pod asks over AgJSON `hitl.ask` + `turn.done
 * outcome:"paused"` with declared `grantModes`, and it renders through
 * {@link HitlPromptInput}.)
 */
export interface ProfilePromptInput {
  id: string;
  kind: "link";
  appId: string;
  requested: "read" | "read-write";
  state: "pending" | "answered" | "declined" | "dismissed";
}

/**
 * An AgJSON HITL ask (spec draft.2, silverprotocol#16) lifted from the
 * fold's PERSISTED declaration — the `AgPausedAsk` record in
 * `turn.done.outcome:"paused".asks[]` (the ask event itself is live-only;
 * the paused record is what a late-joining client renders from). Produced
 * by `hitlPromptsFromFold`; `id === ask.askId`.
 *
 * States encode guuey's ratified dismissal ruling (issue #16): `cancelled`
 * is still-pending-and-re-askable (the card stays answerable), `declined`
 * is the durable explicit deny.
 */
export interface HitlPromptInput {
  id: string;
  kind: "hitl";
  /** The persisted declaration — message, kind, and any declared grantModes. */
  ask: AgPausedAsk;
  state: "pending" | "resolved" | "declined" | "cancelled";
  /** Echo of the chosen declared mode; present iff `state === "resolved"`. */
  grantModeId?: string;
}

/**
 * R10 prompt inputs — a discriminated union (narrow on `kind`). The
 * profile arm is the guuey-wire LINK invite; `hitl` (spec draft.2) carries
 * every AgJSON ask, consent included. (Direct un-narrowed reads of
 * profile-only fields are the one shape this union retired — narrow first.)
 */
export type PromptItemInput = ProfilePromptInput | HitlPromptInput;

/** Everything the plan derives from. All fields are data — no clocks, no DOM. */
export interface TranscriptInputs {
  /**
   * The Reducer's fold (silver mode); null on bypass-frame streams.
   *
   * TURN-SCOPED (guuey#135 kit refinement): the fold owns the TRAILING
   * assistant turns it covers — its settled sources replace that many
   * trailing flat assistant entries, and any earlier flat entries (a
   * rehydrated/persisted prefix the session's Reducer never saw) render as
   * text in front. A fold spanning the whole conversation plans exactly as
   * before, so pure-live sessions are unaffected; persisted-overlay hosts
   * (portal's thread views) can now pass the session fold beside their
   * persisted rows instead of nulling it.
   */
  result: AgReduceResult | null;
  /**
   * The in-flight turn's cumulative text fold (ALWAYS present; the sole
   * assistant text source in bypass mode). Ignored once `status` is back to
   * `ready` — the settled transcript owns finished turns — EXCEPT when
   * `aborted` is set, where it carries the kept partial (R1
   * aborted-partial).
   */
  assistantText: string;
  status: AgentInvokeStatus;
  /** Renderer-supplied elapsed ms in the current status; drives R12 escalation. */
  statusElapsedMs: number;
  /**
   * guuey#2453: renderer-supplied, the wait the connecting turn is in, as the
   * transport reports it (`useConnectWait` keeps it): `busy` while it waits to
   * resend a turn the agent refused at its concurrent-turn ceiling (the
   * saturation retry's `onSaturationWait`, guuey#2604), `waking` while a
   * sleeping app wakes (`coldStartRetry.onWakeWait`). Read only while `status`
   * is `connecting`, where it picks the status line. Absent or null when no
   * such wait is under way.
   */
  connectWait?: ConnectWait | null;
  activeTool: string | null;
  error: { message: string; code: string | null } | null;
  /**
   * guuey#2355 — the agent ended this conversation (`useAgentInvoke`'s
   * `threadClosed`, or a history read's `closed`). Absent or null while it is
   * open. The plan carries it as {@link TranscriptPlan.threadClosed} and does
   * not also draw the error item or reloaded notice row with its code.
   */
  threadClosed?: { code: string; message: string } | null;
  /** Pending/answered asks (R10): the link invite + AgJSON hitl asks (consent). */
  prompts: PromptItemInput[];
  /**
   * The settled conversation, both roles, in order. Assistant entries are
   * the flat-text projection; when `result` is present the FOLD owns
   * assistant content and these entries' assistant text is not re-rendered
   * (one unified plan owns both — spec §9 Change-1).
   */
  messages: TranscriptMessage[];
  historyCards?: HistoryCard[];
  /**
   * guuey#2388: the history read's stored tool calls and the results no card
   * stands for (`@guuey/agent-client`'s `historyToolCalls` /
   * `historyToolResults`, or a load's `toolCalls` / `toolResults`), each
   * ascending by `seq`. The planner splices them by `seq` into the rehydrated
   * turns and draws them with the live tool-call arm; a call whose result a
   * card stands for draws that card right after it. Present only when the
   * read asked for calls and every page honoured the ask; absent, no tool row
   * is drawn from history (today's reload). `results` is empty when results
   * were not asked: each call then draws as a settled call with no result.
   */
  historyTools?: { calls: readonly HistoryToolCall[]; results: readonly HistoryToolResult[] };
  /** R13 rehydration state; absent means loaded. */
  historyState?: "loading" | "gone" | "loaded";
  /**
   * guuey#2858: the loaded history stopped at its page cap on a newest-first
   * read, so the conversation's OLDEST messages are not in `messages`. Plans
   * one quiet R13 line before the conversation. Absent or false when the
   * history is whole, and when a truncated read left out the newest messages
   * instead (an ascending read from an older read plane).
   */
  historyTruncated?: boolean;
  /** R0: optimistic-send lifecycle, keyed by clientMessageId; absent = settled. */
  sendStates?: Readonly<Record<string, SendState>>;
  /**
   * Card taps not yet sent as a turn (guuey#2031), in tap order — renderer-
   * supplied state like `sendStates` (the tap ledger's `pendingTaps`). Each
   * plans as a {@link TapItem} until a message carries its id as
   * `clientMessageId`; the swap happens within one plan. Absent = none.
   */
  pendingTaps?: readonly PendingTap[];
  /** mountKey → live phase (R6 states). Keys match `ViewMountItem.key`. */
  viewPhases?: Readonly<Record<string, ViewHostPhase>>;
  /**
   * mountKey → the host's CSP tripwire verdict (guuey#235): the embedding
   * page's own policy blocked the view. Renderer-supplied like
   * `viewPhases` (`<GuueyView onCspDiagnosis>` → `useTranscript`); a
   * `no-handshake` mount with a diagnosis labels the actionable cause
   * instead of the channel heuristic.
   */
  viewDiagnoses?: Readonly<Record<string, ViewCspDiagnosis>>;
  /**
   * The mount key a host-owned stage/canvas surface currently shows
   * (guuey#204 "promote and reference") — renderer-supplied state, like
   * `sendStates`. When set, the plan emits a compact {@link ViewRefItem}
   * in that mount's transcript slot instead of the full
   * {@link ViewMountItem}, so an interactive surface exists exactly ONCE.
   * Absent (or matching nothing / an expired mount) = today's behavior —
   * every mount renders inline. Hosts derive the key with
   * {@link newestViewKey} rather than hand-building it. Set per host
   * click (via `onViewRef`) this is the SELECTION half of guuey#301's
   * browser-history mechanic; the collapse-ALL-views half is the policy
   * knob `view.presentation: "chips"` — the two compose, this field alone
   * never chips more than the one promoted view.
   */
  promotedViewKey?: string;
  /** The last turn ended by user abort (R1 aborted-partial + "Stopped."). */
  aborted?: boolean;
  /**
   * The last turn was ADOPTED from history after a mid-stream stall
   * (guuey#192's watchdog). Calm renders it identically to a streamed turn;
   * debug appends the recovered marker (spec §3, F10). The hook sets this
   * in the 3b live assembler.
   */
  adopted?: boolean;
}

/** Stable per-item identity — survives streaming updates (spec §7). */
export type ItemKey = string;

/** User-toggled collapse state — OWNED by the renderer, passed in (purity). */
export type TranscriptOverrides = Readonly<Record<ItemKey, { expanded?: boolean }>>;

// ─── DisplayItem variants (one per matrix row) ─────────────────────────────

interface BaseItem {
  key: ItemKey;
  /** Resolved collapse state: policy default, then `overrides[key]` wins. */
  expanded: boolean;
}

/** R0 — the caller's own turn. */
export interface UserMessageItem extends BaseItem {
  kind: "user";
  text: string;
  /** `waiting`: sent while the agent was answering, and waiting for its turn (the per-thread queue). */
  state: "sending" | "waiting" | "sent" | "failed";
  /**
   * The failed-state affordance (policy-gated). Offered when trying the same
   * send again can work: a transient or code-less refusal. A refusal the same
   * send meets again (auth, quota, invalid) carries no Retry.
   */
  retry: boolean;
  /**
   * The failed bubble's one state line when the latest send was refused with
   * a cause the reader can use (guuey#2604): the R11 voice for the turn's code
   * (a host's `copyByCode` first, then a verbatim match, then the built-in
   * per-code line, then a non-transient family's sentence). The turn then
   * draws no separate error item: one turn, one state. Absent: the renderer
   * draws `strings.userCouldntSend`.
   */
  failureLine?: string;
  /**
   * The failed line's face (guuey#2453), the same rule and convention as the
   * error item's `tone`: `retry` draws the line in muted ink with the in-place
   * Retry as its only cue: nothing is broken, it was only slow (an app that
   * did not wake in time). Present only when the refusal's code wears that
   * tone; absent is a fault, drawn in the error colour.
   */
  failureTone?: "retry";
  /**
   * guuey#2608: the failed send's own id (its `clientMessageId`), present only
   * on a `failed` row whose message carried one. A host's Retry names it as
   * `useAgentInvoke`'s `send(…, { replaces })`, so the re-send takes this
   * row's place instead of drawing beside it. On a `waiting` row too: the id
   * its Edit and Remove name (`useAgentInvoke`'s `cancelWaiting`).
   */
  clientMessageId?: string;
  /**
   * The turn is a forwarded view directive (guuey#422 — a `ui/message`
   * doorbell's `<ggui_directive>` carrier, relayed through the composer's
   * send gate). DISPLAY-ONLY: `text` stays wire-verbatim — the calm
   * renderer collapses the bubble into a quiet
   * `strings.directiveContinuation` row (expand reveals the verbatim
   * text); nothing about the wire changes. Collapse is policy-gated
   * (`userMessage.collapseDirectives`) — `false` here means "render as an
   * ordinary bubble" whether because the text is ordinary or the policy
   * says show it.
   *
   * guuey#2031: a directive row is an ACTION turn, never typed speech. With
   * {@link tapLabels} it draws the tapped controls' words; without, the
   * continuation line — a static line on visitor surfaces (no expand).
   * guuey#2384: an A2UI action turn is an action turn too, drawn with its
   * {@link actionSummary} under the same policy and the same raw toggle.
   */
  directive: boolean;
  /**
   * The tapped controls' own words (guuey#2031), one entry per tap; a `null`
   * entry draws the continuation line in its position. Present only on a
   * `directive` row whose message carried a well-formed list.
   */
  tapLabels?: TapLabels;
  /**
   * The turn was sent without words (guuey#2549): its content rode where the
   * kind says (`"context-only"`: on the page context). Present only on a row
   * whose `text` is empty and whose kind this release knows. The renderer
   * draws `strings.contextOnlyTurn` in place of an empty bubble.
   */
  inputKind?: InputKind;
  /**
   * guuey#2384: the row is an A2UI action turn (a form submission written by
   * `writeA2uiActionText`), and this is its human line: the button's label
   * and the values sent, drawn as the turn's words in place of tap labels.
   * Present only on a `directive` row whose text is that form and whose human
   * line holds no control or bidi formatting character (else the turn draws
   * the continuation line). Display-only, like the tap labels: never sent.
   */
  actionSummary?: string;
  /**
   * The renderer offers the wire-verbatim directive in a quiet toggle BELOW
   * the action turn (guuey#2031) — the builder surface's debug preset only
   * (`userMessage.rawDirective`). `expanded` is that toggle's state. Absent or
   * `false`: the turn stands alone, and machine text never reaches a visitor.
   */
  rawDirective?: boolean;
}

/**
 * R0b (guuey#2031) — a card tap drawn at once, before its turn is sent: the
 * same action turn in the sending look, with no disclosure (no directive text
 * exists yet). Its own kind, not a `user` item, so an older custom
 * `userMessage` slot never draws an empty bubble for it.
 */
export interface TapItem extends BaseItem {
  kind: "tap";
  labels: TapLabels;
}

/** R1 — assistant text. */
export interface TextItem extends BaseItem {
  kind: "text";
  text: string;
  markdown: boolean;
  streaming: boolean;
  /** Aborted-partial: kept, marked with `strings.stopped`. */
  stopped: boolean;
  /**
   * What this text IS in the turn. Absent = the answer. `"interim"` =
   * narration: the producer marked the block `phase: "interim"` (AgJSON: an
   * OpenAI `commentary` message, say "let me check the calendar"). Renderers
   * draw interim text as a status line beside the answer, never inside the
   * answer's bubble, and keep it in the transcript: restyled, not hidden.
   * Optional on purpose: a renderer that ignores it shows the text as it
   * always did, and a later tone is one more value, not another flag.
   */
  tone?: "interim";
}

/** R2 — reasoning. */
export interface ReasoningItem extends BaseItem {
  kind: "reasoning";
  label: string;
  text: string;
  streaming: boolean;
}

/** R5 — a data result, embedded inside its R3 row's expansion. */
export interface DataResultItem extends BaseItem {
  kind: "data-result";
  /**
   * A bounded pretty-printed preview — NEVER the full payload (the plan
   * stays cheap; fixture 6). Null for binary/unrenderable content.
   */
  preview: string | null;
  byteCount: number;
  state: "small" | "giant" | "binary" | "empty";
  showBytes: boolean;
  /**
   * guuey#2367: the COMPLETE text, present only when `preview` was cut AND the
   * result is not giant (≤ the giant threshold), so the plan still never carries
   * a giant payload (fixture 6). Additive and optional (N−1): a renderer that
   * does not know it keeps showing `preview`.
   */
  full?: string;
  /** guuey#2367: `"json"` when the text is JSON (pretty-printed), for highlighting; absent otherwise. */
  lang?: "json";
}

/** R3 — one tool call lifecycle line. */
export interface ToolItem extends BaseItem {
  kind: "tool";
  toolCallId: string;
  /** The wire name. */
  name: string;
  /** The humanized display title (policy's humanizer). */
  title: string;
  state: "running" | "done" | "failed" | "orphaned";
  /** Bounded args preview (policy-gated); null when args are hidden. */
  argsPreview: string | null;
  /**
   * The result inside this row's expansion (R5); null while running, and
   * null when the whole result renders as its own media rows (guuey#2369).
   */
  result: DataResultItem | null;
  /**
   * guuey#836 — a ggui_render PRE-GENERATION refusal (`@ggui-ai/protocol`
   * 0.14.0's third `outcome`): the deployment declined the render before
   * doing any work, so there is no view row and no data result — the
   * envelope's own words (message, fix, retry class) are the face. Read
   * through `@guuey/mcp-apps-host`'s typed guard; null for every other
   * result, including a §7.1 render FAILURE (that one still carries a
   * data result). When set, `state` is `"failed"` and `result` is null.
   */
  refusal: PreGenerationRefusal | null;
  /**
   * True when this call's result renders as its own transcript row (an R6
   * view) and calm folds this line into that row's chrome as attribution
   * instead of a standalone line (R4's display-bearing rule).
   */
  attribution: boolean;
  /**
   * guuey#2388: set on a call drawn from a history read that carried no
   * result for it (the host asked for calls only, or none was stored). Its
   * `state` is `"orphaned"`, but the read does not say the call did not
   * finish, so the row draws settled and plain: no "didn't finish" note.
   * Absent on every live row.
   */
  reloadedWithoutResult?: true;
}

/** R4 — a collapsed run of adjacent settled SILENT tools. */
export interface ToolGroupItem extends BaseItem {
  kind: "tool-group";
  label: string;
  tools: ToolItem[];
  failureCount: number;
  /** Non-empty when failureCount > 0 ("1 failed" — badge without unrolling). */
  failureBadge: string | null;
}

/** R6 — a renderable result mounting through the wave-2 host. */
export interface ViewMountItem extends BaseItem {
  kind: "view";
  /** The mount material; null when the locator is dead (R13 expired path). */
  mount: ViewMount | null;
  channel: ViewMountChannel | null;
  /** Live host phase, or the R13 dead-locator state. */
  phase: ViewHostPhase | "expired";
  /** The channel-aware state label the renderer shows for non-connected phases. */
  label: string | null;
  /**
   * The CSP tripwire's verdict when the embedding page blocked this view
   * (guuey#235) — WHY a `no-handshake`; `label` already carries its
   * message, this is the structured form for renderers/debug sinks.
   */
  diagnosis: ViewCspDiagnosis | null;
  /** Calm chrome: "via {tool}" when this mount broke an R4 group. */
  attribution: string | null;
  /** The producing call's humanized title (live mounts); null for history cards. */
  toolTitle: string | null;
  /**
   * The persisted `ui://` locator a mounted card's runtime actions bind to
   * (guuey#158) — the block's `uiData.resourceUri` for live mounts, the
   * card's own persisted identity for history snapshots; never a ggui
   * shell's synthetic payload uri. `null` → the host's relay answers its
   * in-band "not available" stub.
   */
  actionScope: string | null;
  /**
   * The card's tool data — the producing call's arguments and the tool's
   * result as the transcript holds them — which the view host sends the
   * mounted view as the spec's `ui/notifications/tool-input` and
   * `ui/notifications/tool-result` after its `initialized`. Live mounts read
   * the fold's call + result; history cards the stored snapshot (result
   * only). Absent when the transcript holds neither.
   */
  toolData?: ViewToolData;
}

/**
 * R6's "promote and reference" chip (guuey#204): stands in for the ONE
 * {@link ViewMountItem} a host's stage/canvas currently shows
 * (`TranscriptInputs.promotedViewKey`), so the interactive surface exists
 * exactly once. `key` is the replaced mount's key — overrides and phase
 * reports keep their identity if the item swaps back to a full mount.
 */
export interface ViewRefItem extends BaseItem {
  kind: "viewRef";
  /** The display title (the producing call's, or the strings fallback). */
  title: string;
  /**
   * The full resolved chip text — `strings.viewPromoted(title)` for the
   * selected chip, `strings.viewChip(title)` / `viewChipExpired(title)`
   * for the rest under chips presentation (guuey#301).
   */
  label: string;
  /**
   * True when this chip's mount is the one the host's stage currently
   * shows (`key === promotedViewKey` and mountable). Renderers style it
   * as the active history entry (guuey#301).
   */
  selected: boolean;
  /**
   * The underlying mount's phase — chips presentation keeps expired /
   * unresolved views honest instead of hiding their state (guuey#301).
   */
  phase: ViewHostPhase | "expired";
}

/**
 * R6b — a guuey A2UI surface drawn natively (guuey#2366), from a tool
 * result's `"com.guuey/a2ui"` carrier. Planned only under `policy.a2ui.render`;
 * with it off (the default until a kit draws the kind) the carrier keeps
 * today's face, the tool row with its JSON preview.
 *
 * The item is pure: its component draws from the item and the context only.
 * Local edits and the `sending` overlay are host-owned transcript state.
 */
export interface A2uiItem extends BaseItem {
  kind: "a2ui";
  surfaceId: string;
  /** The surface's monotonic revision in this plan (the count of carriers that drew it). */
  revision: number;
  title: string | null;
  /** The resolved, validated tree. Children are nested and ids are kept for keys. */
  root: A2uiNode | null;
  /** The server data model at this revision (the host's edit store layers local edits on top). */
  dataModel: A2uiJsonObject;
  /** The declared model: data path → the constraint of the input bound there. */
  fields: { [path: string]: A2uiFieldSpec };
  /**
   * open: interactive; sending: an action turn for this surface is in flight;
   * submitted: an action row follows the latest revision; superseded: a later
   * revision draws below, or a later carrier for this surface took the old face.
   */
  phase: "open" | "sending" | "submitted" | "superseded";
  /**
   * guuey#2384: on a `sending` or `submitted` revision, the action turn that
   * moved it there (its action id, the turn's `clientMessageId`). A host's
   * "Edit answers" reopens the revision against this one turn, so a later
   * submit closes it again.
   */
  actionId?: string;
  /**
   * The resolved chip line a superseded revision draws instead of its tree
   * (`strings.a2uiUpdatedBelow(title)`, or `strings.a2uiCouldntDraw` when the
   * carrier after it took the old face); null while the revision draws.
   */
  label: string | null;
  /** Calm chrome: "via {tool}" (R4's display-bearing rule, like a view). */
  attribution: string | null;
  /** The producing call's humanized title; null for a result drawn without its call. */
  toolTitle: string | null;
  origin: "live" | "history";
}

/** R7 — media blocks. */
export interface MediaItem extends BaseItem {
  kind: "media";
  media: "image" | "audio" | "file" | "document";
  source: AgSource;
  name: string | null;
  presentation: "inline" | "chip";
  /**
   * guuey#2369 — what the renderer loads, decided by the plan from
   * `policy.media` (`mediaDisplay`): only `data:`, `blob:` and media-origin
   * sources ever load; an off-origin https URL is a link chip.
   */
  display: MediaDisplay;
  /**
   * The call whose result carried this media (it renders in flow after that
   * call's row); null for media the assistant emitted itself.
   */
  toolCallId: string | null;
}

/** R8 — code blocks. */
export interface CodeItem extends BaseItem {
  kind: "code";
  language: string;
  code: string;
  wrap: boolean;
}

/** R9 — a citation run collapsed to a chip row. */
export interface CitationsItem extends BaseItem {
  kind: "citations";
  label: string;
  sources: { title: string | null; url: string | null }[];
  style: "chips" | "list";
}

/** R10 — the guuey-wire account-LINK prompt card (the original arm). */
export interface ProfilePromptItem extends BaseItem {
  kind: "prompt";
  /** The `PromptItemInput.id` this row records — the host's resolution key. */
  promptId: string;
  promptKind: "link";
  appId: string;
  requested: "read" | "read-write";
  state: "pending" | "answered" | "declined" | "dismissed";
  /** Raw ask payload, populated only under the debug policy. */
  raw: JsonValue | null;
}

/**
 * R10 — an AgJSON HITL ask card (spec draft.2). Display keys off each
 * mode's `label`/`description` ONLY — ids are echo-only identity, and
 * mode SEMANTICS are asker-scoped (normative: never hard-code meaning
 * onto an id string). `cancelled` renders as a dismissed record that is
 * still answerable when expanded (guuey's re-askable ruling); `declined`
 * and `resolved` are settled records.
 */
export interface HitlPromptItem extends BaseItem {
  kind: "prompt";
  promptId: string;
  promptKind: "hitl";
  /** The persisted declaration — carried so answer construction/validation has the record. */
  ask: AgPausedAsk;
  /** The asker's message, when it sent one. */
  message: string | null;
  askKind: AgPausedAsk["kind"];
  /** Declared accept variants; empty = a plain accept/decline ask. */
  grantModes: readonly AgGrantMode[];
  /**
   * The OAuth arm (guuey#178): set when the ask is `kind:"auth"` with
   * `authConfig.scheme:"oauth2"` + an `authorizationUrl`. There is no
   * answer door for this ask — a mode pick OPENS `authorizationUrl` with
   * `&mode=` + `&returnTo=` appended (`oauthAuthorizeHref`); "Not now" is a
   * plain dismissal. `null` for every other ask. `upfront` (guuey#605) marks
   * a connection REQUIRED BEFORE USE — the turn carrying this ask was
   * refused, not answered.
   */
  oauth: OAuthAuthorizeAsk | null;
  /**
   * How this ask can be answered from the chat (guuey#1860, `hitlAnswerChannel`).
   * `none` renders the ask as information with no actions, and every surface
   * refuses to dispatch an answer for it; `oauth` is non-null only for `broker`.
   */
  answer: HitlAnswerChannel;
  state: "pending" | "resolved" | "declined" | "cancelled";
  /** Echo of the chosen mode id (identity, never displayed as meaning). */
  chosenModeId: string | null;
  /** Resolved display text for the chosen mode (label, else the id as literal text). */
  chosenModeLabel: string | null;
  /** Raw ask payload, populated only under the debug policy. */
  raw: JsonValue | null;
}

/** R10 union — narrow on `promptKind`. */
export type PromptItem = ProfilePromptItem | HitlPromptItem;

/**
 * R16 — a `role:"notice"` session annotation (spec draft.2): a labeled,
 * NON-conversational row that must never read as agent-authored.
 */
export interface NoticeItem extends BaseItem {
  kind: "notice";
  text: string;
  /** Provenance facet; null when the producer omitted it. */
  source: AgNoticeSource | null;
  /** Resolved provenance display — the facet verbatim under debug, else null. */
  sourceLabel: string | null;
  /**
   * Present when the notice stands for a failed turn (a reload): its code, or
   * null. The `text` is then the live error's copy for that code. No Retry is
   * offered: the failure is past.
   */
  failure?: { code: string | null };
}

/** R11 — a coded, human-worded error notice. */
export interface ErrorItem extends BaseItem {
  kind: "error";
  /**
   * The source message (wire body or client-side error copy), regardless of
   * policy — `copy` is the calm family sentence; overrides that keep a
   * surface's own voice (the widget renders pod messages verbatim) need the
   * original without opting into debug's `verbatim` formatting.
   */
  message: string;
  family: "auth" | "quota" | "transient" | "invalid";
  /**
   * The item's face (guuey#2453), the same convention as a refused bubble's
   * `failureTone`: `retry` draws the plain surface with the in-place Retry as
   * its only cue: nothing is broken, it was only slow (an app that did not
   * wake in time). Absent is a fault, drawn with the error tint. The planner
   * sets it only for a code that wears the retry tone.
   */
  tone?: "retry";
  code: string | null;
  copy: string;
  /** The wire message verbatim, populated only under the debug policy. */
  verbatim: string | null;
}

/**
 * R13 — history rehydration boundary states. `truncated` (guuey#2858): the
 * loaded history leaves out the conversation's oldest messages, said once
 * before the earliest one drawn.
 */
export interface HistoryBoundaryItem extends BaseItem {
  kind: "history-boundary";
  state: "loading" | "gone" | "truncated";
  label: string;
}

/** R14 — the compaction divider. */
export interface CompactionItem extends BaseItem {
  kind: "compaction";
  label: string;
}

/** R15 — the trust invariant: labeled, collapsed, never blank, never raw. */
export interface UnknownItem extends BaseItem {
  kind: "unknown";
  label: string;
  typeName: string;
  byteSize: number;
  /** Pretty-printed payload, populated only under the debug policy. */
  raw: JsonValue | null;
}

export type DisplayItem =
  | UserMessageItem
  | TapItem
  | TextItem
  | ReasoningItem
  | ToolItem
  | ToolGroupItem
  | DataResultItem
  | ViewMountItem
  | ViewRefItem
  | A2uiItem
  | MediaItem
  | CodeItem
  | CitationsItem
  | PromptItem
  | NoticeItem
  | ErrorItem
  | HistoryBoundaryItem
  | CompactionItem
  | UnknownItem;

/**
 * guuey#2604: one saturation-retry wait, as `@guuey/agent-client`'s
 * `onSaturationWait` reports it: the refused try (1-based) and the budget.
 */
export interface SaturationWait {
  attempt: number;
  totalAttempts: number;
  /**
   * guuey#2608: whole seconds until the transport sends again, when the
   * renderer counts the wait down (it ticks this from the reported `waitMs`,
   * as it ticks `statusElapsedMs`). Absent, or 0 once the resend is under
   * way: the line names no time.
   */
  secondsLeft?: number;
}

/**
 * guuey#2453: the wait a connecting turn is in, one ladder: the agent is busy
 * (its {@link SaturationWait}), or the app is waking. See
 * {@link TranscriptInputs.connectWait}.
 */
export type ConnectWait = ({ kind: "busy" } & SaturationWait) | { kind: "waking" };

/** R12/§4 — the derived status line with its resolved copy. */
export interface StatusLineItem {
  kind: "status";
  key: "status";
  state:
    | "connecting"
    | "starting"
    | "long-start"
    | "busy"
    | "waking"
    | "thinking"
    | "using-tool"
    | "aborted";
  copy: string;
  /**
   * guuey#2608: the words a live region announces, present only when they
   * differ from `copy`. The busy line's countdown ticks every second in
   * `copy`; `announce` holds the same line without it, so a screen reader
   * hears each attempt once, never each tick.
   * guuey#2453: it is also the row's steady form, the line without its
   * per-second change, which a host that draws the status on one row (a
   * header) draws as `announce ?? copy`.
   */
  announce?: string;
  /** Literal state + elapsed, populated only under the debug policy. */
  detail: string | null;
}

/**
 * Why a pending card tap closed without becoming a turn (guuey#2031):
 *  - `not-enqueued` — the relay's answer tells the card's runtime the gesture
 *    is not on any pipe; it rings no doorbell (it shows its own notice);
 *  - `consumed-live` — a live consume drained it; no doorbell, no user row;
 *  - `relay-failed` — the relay itself rejected;
 *  - `relay-timeout` — the relay had not answered within the relay grace;
 *  - `no-doorbell` — enqueued, but no doorbell came within the grace;
 *  - `refused` — the chat could not take the doorbell (unavailable);
 *  - `not-sent` — sent, but no message with its id ever committed (the send
 *    refused, or an agent client that ignores the send options).
 *
 * A tap held undrawn while the host's turn was live (see the ledger's
 * `deferDraw`) closes with the same reasons; it was never on screen.
 */
export type TapWithdrawReason =
  | "not-enqueued"
  | "consumed-live"
  | "relay-failed"
  | "relay-timeout"
  | "no-doorbell"
  | "refused"
  | "not-sent";

/**
 * The debug sink's event union (spec §5's `onDebugEvent`, shipped as real
 * API in the #135 refinement wave) — built strictly from what the kit
 * actually knows, never invented telemetry:
 *
 *  - `view-phase`: an R6 mount's host-phase transition (incl. the R13
 *    `expired` verdict from a failed locator resolution);
 *  - `unknown-block`: an R15 sighting — a block type this kit version does
 *    not know rendered as a labeled row;
 *  - `turn-recovered`: the #192 adopted-turn marker resolved on the plan.
 *
 * The sink only fires under the debug policy (`debugDetail`) — `calm`
 * ignores it by design (spec §5's per-preset row).
 */
export type ChatDebugEvent =
  | {
      type: "view-phase";
      key: ItemKey;
      phase: ViewHostPhase | "expired";
      /** Present when the host's CSP tripwire diagnosed the failure (guuey#235). */
      diagnosis?: ViewCspDiagnosis;
    }
  | { type: "unknown-block"; key: ItemKey; typeName: string; byteSize: number }
  | { type: "turn-recovered"; marker: string }
  /**
   * A view pushed a `ui/update-model-context` snapshot and the kit's
   * default sink recorded it (guuey#335). The snapshot itself is a
   * COMPLEMENT — producers mirror it server-side — so the debug surface
   * carries the fact and the size, not the payload.
   */
  | { type: "model-context-update"; byteSize: number }
  /**
   * A locator `resources/read` MISSED — the wired reader returned nothing
   * or threw (guuey#408, the #401-class fail-loud lesson): a transport
   * whose fallback never works is invisible when primary delivery
   * succeeds and load-bearing exactly when it fails, so the miss must SAY
   * SO somewhere observable. Carries the uri + lifecycle origin so a
   * 100%-miss pattern is diagnosable from the builder surface; fires only
   * when a reader was wired and failed (a reader-less host's placeholder
   * is by construction, not a failure). Debug-only like every event here
   * — calm end-user UX keeps deny == miss un-oracled.
   */
  | { type: "locator-read-miss"; key: ItemKey; resourceUri: string; origin: "live" | "history" }
  /**
   * A pending card tap was withdrawn without becoming a turn (guuey#2031):
   * counts-only — the reason, never the tap's words or ids. `no-doorbell` is
   * the one a runtime change would show (it rang no doorbell within the grace).
   */
  | { type: "tap-withdrawn"; reason: TapWithdrawReason }
  /**
   * `clearConversation()`'s server-erasure outcome (guuey#526). The clear
   * itself is ALWAYS local-first and never blocks on this — the contract's
   * unlinkability fallback says a denied/failed delete still clears the
   * device and surfaces "nothing louder than a debug line"; this event IS
   * that line. `"skipped"` = no platform door to call (no `apiBaseUrl`,
   * or no thread ever minted) — the local-only clear, by construction.
   */
  | {
      type: "thread-delete";
      threadId: string | null;
      outcome: "deleted" | "denied" | "failed" | "skipped";
    }
  /**
   * The guest → signed-in merge's outcome (`mergeGuestThreads`): the host
   * handed the kit a bearer where it had only a guest identity. `"merged"`
   * carries the count and is the only outcome that rotates the guest secret;
   * `"unsupported"` = a plane without the merge route (the signed-in turn
   * starts its own thread, as before); `"skipped"` = no `apiBaseUrl` or no
   * `appId` to call with. Debug-only, like every event here.
   */
  | {
      type: "guest-merge";
      threadId: string | null;
      outcome: "merged" | "unsupported" | "failed" | "skipped";
      moved?: number;
    }
  /** An A2UI carrier's facts (guuey#2366), once each per sighting: see {@link A2uiDebugEvent}. */
  | A2uiDebugEvent;

/**
 * guuey#2366: an A2UI carrier's debug facts, counts-only, carried on
 * {@link TranscriptPlan.a2uiEvents} and fired to the debug sink as
 * {@link ChatDebugEvent}s, once per sighting, by the web transcript hook.
 * `a2ui-invalid`: the carrier took the old face (its validator reason,
 * `too-many-items` past the per-transcript cap, or `tool-failed` on a failed
 * result); `key` is its tool row's. `a2ui-degraded`: a drawn revision carries
 * in-place degrades; `key` is its item's. `a2ui-orphan`: an update for a
 * surface no createSurface opened drew nothing; `key` is its tool row's.
 */
export type A2uiDebugEvent =
  | { type: "a2ui-invalid"; key: ItemKey; reason: A2uiInvalidReason | "too-many-items" | "tool-failed" }
  | { type: "a2ui-degraded"; key: ItemKey; counts: A2uiDegradeCounts }
  | { type: "a2ui-orphan"; key: ItemKey; surfaceId: string };

/**
 * One renderable view the plan saw, BEFORE any chips/promotion pass —
 * the host-canvas contract (guuey#301): everything a stage needs to
 * render the selected mount and label a history rail, in transcript
 * order (history cards first, live mounts after — the same order the
 * items carry).
 */
export interface PlanViewSummary {
  key: ItemKey;
  /** The display title (the producing call's, or the strings fallback). */
  title: string;
  /**
   * `"expired"` covers a retired card too; {@link PlanViewSummary.retired} tells the two apart for a
   * stage that draws its own face.
   */
  phase: ViewHostPhase | "expired";
  /** True when the expired card is a RETIRED one (guuey#3372): its feature is gone, not the card. */
  retired?: true;
  channel: ViewMountChannel | null;
  /** Null when the locator is dead (the R13 expired path). */
  mount: ViewMount | null;
  /** The persisted `ui://` locator actions bind to (guuey#158), or null. */
  actionScope: string | null;
  /**
   * Provenance: a LIVE fold mount vs a persisted HISTORY card. The roster
   * is in transcript order (history cards sit with the settled prefix), so
   * "newest" recency needs this — live outranks history, exactly
   * {@link newestViewKey}'s walk.
   */
  origin: "live" | "history";
}

export interface TranscriptPlan {
  /** Ordered, stable keys (spec §7's determinism contract). */
  items: DisplayItem[];
  /** Null when there is nothing to show (`ready`, `responding`). */
  status: StatusLineItem | null;
  /**
   * The #192 recovered-turn marker: the resolved marker string under the
   * debug policy when `inputs.adopted` is set, else null — calm plans stay
   * byte-identical to a streamed turn's (fixture 17).
   */
  recovery: string | null;
  /**
   * Every view the plan saw (guuey#301's host-canvas contract) — present
   * regardless of `view.presentation`, so a stage can render the selected
   * mount even when the transcript shows only chips.
   */
  views: PlanViewSummary[];
  /**
   * guuey#605 — the typed refusal: non-null while one or more
   * `authMode:'upfront'` OAuth servers are PENDING connection, naming them.
   * The runtime refuses every turn (no model call) until they are connected,
   * so a surface renders the connect step first and holds its composer; a
   * dismissed card releases the gate (the pod re-cards next turn — a "no"
   * never bricks the chat). `null` on every ordinary plan.
   */
  authRequired: AuthRequired | null;
  /**
   * guuey#2355 — the agent ended this conversation: its machine-readable
   * `code` and the `message` the person reads, verbatim (plain text, never
   * markdown). A surface draws its closed state from it (the kit's
   * transcripts draw a banner; `<GuueyChat>` also holds its composer). The
   * message is voiced here ONLY: the plan draws no error item and no
   * reloaded notice row carrying the same code. `null` on every open plan.
   */
  threadClosed: ThreadClosedNotice | null;
  /**
   * guuey#2366: the A2UI debug facts this plan produced, in transcript order.
   * Present only under the debug policy and only when non-empty, so a calm
   * plan stays byte-identical (fixture 17).
   */
  a2uiEvents?: A2uiDebugEvent[];
}

/** See {@link TranscriptPlan.threadClosed}. */
export interface ThreadClosedNotice {
  code: string;
  message: string;
}
