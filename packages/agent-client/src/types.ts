/**
 * Public types for the base-platform chat client.
 *
 * The hook's behaviour is platform-agnostic; its three host couplings —
 * thread-id storage, client-message-id generation, and the network transport
 * (which also carries anonymous identity) — are INJECTED by the consumer via
 * {@link AgentInvokeAdapters}. Web (Studio) passes localStorage / crypto /
 * credentialed-cookie fetch; React-Native (Portal) passes AsyncStorage /
 * getRandomValues / header-identity SSE fetch. Anonymous identity is per-host,
 * not per-platform: a web host with no usable cookie jar (an embedded
 * third-party iframe) carries its own guest secret in a header too — see
 * `createWebAdapters`'s `getGuestSecret`. This mirrors the ggui
 * `MessageStorageAdapter` injection pattern.
 */

import type { AgBlock, AgClientCapabilities, AgMessage, AgNoticeSource, AgReduceResult, JsonValue } from "@silverprotocol/core";
import type { UserPartCandidate, UserPartKind } from "./user-parts.js";
import type { InputKind } from "./input-kinds.js";

/**
 * A turn-context block: text only in v1 (the runtime refuses any other kind). Defined here, in the transport's import
 * closure, so that closure never reaches `invoke-body-v2` (which reads `@guuey/mcp-apps-host`'s TapLabels).
 */
export type TurnContextBlock = Extract<AgBlock, { type: "text" }>;

/** A flat chat turn as rendered by the consumer UI. */
export interface AgentMessage {
  /**
   * `notice` is a non-conversational row a reload rehydrates: a framework
   * notice, or the row that stands in a failed turn's place (see `failure`).
   * Never the agent's words. Live turns never carry it (the fold does).
   */
  role: "user" | "assistant" | "notice";
  text: string;
  /**
   * The invoke body's `clientMessageId`, present on user turns this client
   * sent live (the optimistic push tags it), and on history-rehydrated user
   * turns when the read plane serves the key the send carried. Assistant turns
   * omit it. The transcript renderer's R0 send-lifecycle join key
   * (`UseAgentInvokeReturn.sendStates`), and how an adoption keeps a live
   * row's `precedingTurnCount`.
   */
  clientMessageId?: string;
  /**
   * How many AGENT TURNS had already arrived when this user row was
   * appended (guuey#1333) — the live interleave key the transcript planner
   * merges on. Stamped on `role: "user"` rows this client sent live, and
   * kept on history's copy of those rows when the hook adopts a turn from
   * history (`adoptedTranscript`, guuey#2445).
   *
   * Live, the transcript is assembled from two DISJOINT lists: these
   * messages hold the user rows, the fold holds the agent turns (the wire
   * sends no user message into the fold). With no shared member the planner
   * paired them by ARRAY INDEX, so an unprompted welcome card or a card
   * chip click — both agent turns with no user row — shifted every
   * subsequent pairing and an answer rendered under a question it did not
   * answer. Omitting it is safe: the planner falls back to index pairing.
   */
  precedingTurnCount?: number;
  /**
   * The read plane's transcript `seq` for history-rehydrated entries
   * (guuey#423) — server-allocated, gap-free per thread. Present ONLY on
   * rows the history loader mapped; live turns carry none. The transcript
   * planner uses it to interleave persisted cards at their true positions
   * instead of the R13 tail.
   */
  seq?: number;
  /**
   * The agent's INTERIM narration for this message ("let me check the
   * calendar"), when the read plane split it out of the stored answer
   * (`GET /v1/threads/:id/messages`' `narration`). History-rehydrated
   * assistant rows only; live turns carry narration in the fold instead.
   * `text` is the answer, and may be empty on a narration-only message. The
   * transcript kit draws each line as a status line, as it does live.
   */
  narration?: string[];
  /** A rehydrated notice's provenance, when the read plane names a known one. */
  noticeSource?: AgNoticeSource;
  /**
   * On a rehydrated `notice` that stands in a failed turn's place (the read
   * plane's `failure`): its code, or null on a row stored before codes were
   * persisted. `text` is the reader line the turn ended with.
   */
  failure?: { code: string | null };
  /**
   * On a card-action user row (guuey#2031): the tapped controls' own words,
   * one entry per tap the row stands for (`null` for a tap with none). Set on a
   * live row by `send(input, { tapLabels })`, and on a rehydrated one when the
   * read plane projects it. DISPLAY-ONLY: `text` stays the directive the view
   * sent. Optional by design, like {@link precedingTurnCount}: absent, the
   * transcript draws the turn's continuation row, exactly as before.
   *
   * Structurally `@guuey/mcp-apps-host`'s `TapLabels`, spelled out here because
   * this module is in the transport's import closure, which carries no
   * `@guuey/mcp-apps-host` (see `./transport`); `types.tap-labels.test.ts`
   * holds the two spellings equal.
   */
  tapLabels?: readonly (string | null)[];
  /**
   * On a user row sent without words (guuey#2549): where its content rode
   * (`text` is `""`). Set on a live row by `send("", { inputKind })`.
   * DISPLAY-ONLY: a transcript draws its own line for the turn in place of an
   * empty bubble.
   */
  inputKind?: InputKind;
}

/**
 * The optional second argument of {@link UseAgentInvokeReturn.send}
 * (guuey#2031). Both members exist for a card tap's turn; an ordinary send
 * passes neither.
 */
export interface SendOptions {
  /**
   * The turn's id, minted beforehand with
   * {@link UseAgentInvokeReturn.newClientMessageId} when the host already
   * draws the turn (a pending tap row) under that id. Absent, the hook mints
   * one as always. It is the idempotency key on the body and the join key of
   * the optimistic row and `sendStates`.
   */
  clientMessageId?: string;
  /**
   * The tap's own words, one entry per tap (see {@link AgentMessage.tapLabels}).
   * Run through the writer contract (`writeTapLabels`) at send: a list that
   * breaks it rides neither the optimistic row nor the body.
   */
  tapLabels?: readonly (string | null)[];
  /**
   * The turn's parts: images, a recording, text files and documents, each the protocol's own block of that kind
   * (`{ type, source }`). The source is inline `base64` (with its `mediaType`), an `https` link the app already has
   * (which the runtime fetches once, and which this package never logs or stores), or an object the app uploaded to
   * this conversation (`{ type: "file", fileId }`, only once the conversation has a thread). Judged at send by
   * `validateUserParts` on size and shape only (`./user-parts` holds the caps): which kinds and media types an agent
   * takes is its runtime's word, never this package's. A refused list is not sent at all: the send ends with
   * `PARTS_INVALID`. A turn that goes as request shape 1 (a runtime that advertised no newer shape) carries attached
   * images only, and any other part ends the send with `PARTS_INVALID` too. A runtime that does not acknowledge every
   * part on its `session` frame ends the turn with `PARTS_UNSUPPORTED` before any reply, since an older runtime would
   * otherwise answer without them.
   *
   * Typed as the judge reads it ({@link UserPartCandidate}), not as the accepted `UserPart`: the judge reads strings
   * and decides, so a caller holding a part it did not type (a JavaScript caller, a file read off disk) passes it as it
   * is and gets the judge's refusal.
   */
  parts?: readonly UserPartCandidate[];
  /**
   * This message's context: text blocks the client adds to the turn beside the person's words (what the page knows
   * that the person did not type). It is UNTRUSTED per-turn context, like `pageContext`: it comes from the client, so
   * anyone who controls the page can write it, and the agent is told to treat it as untrusted. It ranks below the
   * builder's session context, which is set from the builder's own server. It rides `run.context` in request shape 2
   * and the `turnContext` key in shape 1; an empty list is the same as none.
   */
  turnContext?: readonly TurnContextBlock[];
  /**
   * A turn without words (guuey#2549): pass `input` as `""` (blank text reads
   * as `""`) and name where the content rides. `"context-only"`: it rode on
   * the page context the app sends with every turn (a photo the app
   * uploaded, say). Ignored beside text, where the text is the turn.
   *
   * The agent's runtime judges it: an agent that does not take such a turn
   * (or not yet: one with its own code takes it only once it has declared the
   * kind, and an older runtime never does) refuses it before it starts, the
   * row reads failed, and `errorCode` is `INPUT_KIND_NOT_ADVERTISED`; send the
   * turn with a few words instead. {@link UseAgentInvokeReturn.acceptedInputKinds}
   * says what the agent last offered, as a hint for the UI.
   */
  inputKind?: InputKind;
  /**
   * The `clientMessageId` of a failed send this one sends again (a Retry,
   * guuey#2608). When that row is still marked `"failed"` in
   * {@link UseAgentInvokeReturn.sendStates}, it leaves the transcript (with
   * its empty reply placeholder) and its ledger entry as this send starts, so
   * the retried turn is drawn once, not beside its old "Couldn't send" row.
   * Local only: never sent, and this send still takes its own id. Ignored for
   * a row that is not marked failed (it reached the agent, so it stays).
   */
  replaces?: string;
}

/**
 * A cross-app profile LINK invite surfaced mid-stream by the pod's
 * `profile-link-needed` SSE event (nocode-runtime linkcoh T3). Emitted when an
 * unlinked byo end-user's declared profile posture booted, inviting them to
 * link their guuey account (via the named `/link` ceremony) so they earn the
 * guuey-wide cross-app profile. `requested` mirrors the pod's `ProfileAccess`
 * posture verbatim (the builder's declared access, not a live ask) — the
 * literal union is inlined rather than imported to keep this client SDK free
 * of any backend-package dependency. (Consent itself is no longer a bespoke
 * event: it rides AgJSON `hitl.ask` + `turn.done outcome:"paused"` in the
 * fold and is answered through `createHitlAnswerRelay` — guuey#207.)
 */
export interface ProfileLinkRequest {
  appId: string;
  requested: "read" | "read-write";
}

/**
 * A persisted generative-UI card rehydrated from thread history — the verbatim
 * `AgArtifact` snapshot the pod stored on a `kind: "card"` row, tagged with its
 * transcript position. A block-preserving renderer interleaves these with
 * {@link AgentMessage}s (and the live {@link UseAgentInvokeReturn.reduceResult}
 * fold) by ascending `seq`. `cardSnapshot` is forwarded opaquely from the read
 * plane — the SDK does not re-parse it into AgEvents.
 */
export interface HistoryCard {
  seq: number;
  at: string;
  cardSnapshot: JsonValue;
  /**
   * The producing tool's wire name, when the read plane persists it
   * (guuey#402 — the platform half writes it at fold time; rows predating
   * that carry none). The kit humanizes it into the chip title; absent →
   * the generic fallback, exactly as before.
   */
  toolName?: string;
}

/**
 * A tool result rehydrated from thread history that NO card stands for
 * (guuey#2487): a result with no UI resource (an in-process tool's
 * `structuredContent`, or its text alone) that a host drew from live. The read
 * plane serves it only when asked (`fetchThreadHistory`'s `includeToolResults`).
 * A host matches it by `toolName`, as it matches the live `tool.start`, and
 * interleaves it by `seq` like a {@link HistoryCard}. The kit draws nothing for
 * it: what it means is the host's.
 *
 * A `toolCallId` is unique across the whole thread (the model provider's
 * contract; every minter here keeps it). The reader relies on that: a result
 * whose id a card row anywhere in the read names is left out, since the card
 * already stands for it.
 */
export interface HistoryToolResult {
  /** The transcript position of the row that carries the result. */
  seq: number;
  at: string;
  toolCallId: string;
  /** The tool's raw wire name, when the read plane found the call; absent otherwise (never a guess). */
  toolName?: string;
  /**
   * The stored `tool-result` block, without its `_meta`, as AgJSON's stored
   * record reader reads it (`content`, `outcome`, `isError`,
   * `structuredContent`, …): a block it cannot read is left out, never altered.
   */
  block: Extract<AgMessage["content"][number], { type: "tool-result" }>;
  /** The block's `structuredContent`, when it carries one: what a host most often draws from. */
  structuredContent?: JsonValue;
}

/**
 * A stored tool call rehydrated from thread history (guuey#2388), so a reload
 * can draw the tool row the live session drew. The read plane serves it only
 * when asked (`fetchThreadHistory`'s `includeToolCalls`), as a four-field view
 * of the stored call, and this client reads each field on its own: any other
 * field a later writer adds is ignored, never fatal.
 */
export interface HistoryToolCall {
  /** The transcript position of the row that makes the call. */
  seq: number;
  at: string;
  /** What the live tool-call arm reads off a `tool-call` block. */
  call: { toolCallId: string; name: string; title?: string; input: JsonValue };
  /**
   * The card row on the same read that stands for this call's result: its
   * position, and its `tool-result` part when that part reads. Absent when no
   * card row the read holds names this call.
   */
  card?: { seq: number; result?: HistoryToolResult["block"] };
}

/**
 * Persists the durable `threadId` per app so a reload continues the same
 * conversation. `load` may be sync (localStorage) or async (AsyncStorage).
 */
export interface ThreadIdStore {
  load(key: string): string | null | Promise<string | null>;
  save(key: string, threadId: string): void | Promise<void>;
}

/** Generates a fresh client-message id (idempotency key for B1 dedup). */
export type GenerateId = () => string;

/** One invoke request handed to the transport. */
export interface InvokeRequest {
  /** Fully-resolved POST target (already normalised to end in `/agent/invoke`). */
  url: string;
  /** JSON request body, built by `buildInvokeBody` (shape 1, `InvokeBody`) or `buildInvokeBodyV2` (shape 2, `InvokeBodyV2`). */
  body: unknown;
  /** Aborts the in-flight stream. */
  signal: AbortSignal;
  /**
   * Called when the server refuses this request because its conversation is still answering (`SESSION_BUSY`, never a
   * full queue). `true` means the sender holds the message itself, behind an earlier one: the refusal surfaces at once,
   * with no wait and no re-send. Absent, or `false`: `withSaturationRetry` waits and sends it once more.
   */
  onBusy?: () => boolean;
}

/**
 * Opens an invoke request and yields decoded UTF-8 text chunks of the SSE
 * stream (the hook accumulates + parses frames itself). MUST throw on a
 * non-OK response or network failure. Owns headers + identity entirely, so
 * the hook never sees cookies, bearer tokens, or guest secrets.
 */
export type InvokeTransport = (req: InvokeRequest) => AsyncIterable<string>;

/**
 * The persisted transcript for a thread, or a signal that it no longer exists.
 *
 * `cards` is populated ONLY when the loader opts in (see
 * `fetchThreadHistory`'s `includeCards`); the default text-only mapping omits
 * it so existing text-only consumers (portal-native) are unaffected. When
 * present it carries the thread's persisted {@link HistoryCard}s for a
 * block-preserving renderer to interleave by `seq`.
 */
export type HistoryLoadResult =
  | {
      messages: AgentMessage[];
      cards?: HistoryCard[];
      /**
       * guuey#2487: the thread's tool results with no UI resource, ascending by
       * `seq`, ONLY when the loader opts in (`fetchThreadHistory`'s
       * `includeToolResults`). Empty against a read plane that predates them.
       */
      toolResults?: HistoryToolResult[];
      /**
       * guuey#2388: the thread's stored tool calls, ascending by `seq`, ONLY
       * when the loader asked (`fetchThreadHistory`'s `includeToolCalls`) AND
       * every page of the read echoed `toolCalls` in its `include`. Absent
       * otherwise (not asked, a read plane that predates calls, or one that
       * stopped honouring them mid-read): draw no tool rows.
       */
      toolCalls?: HistoryToolCall[];
      /** The conversation was ended by its agent (see {@link ThreadClosed}); absent while it is open. */
      closed?: ThreadClosed;
      /**
       * guuey#2858: the read stopped at its page cap with rows left, so
       * `messages` (and `cards`) do not hold the whole conversation. On a
       * newest-first read the rows left out are the OLDEST; on a read plane
       * that predates the order they are the newest. Absent when the read
       * holds every row.
       */
      truncated?: true;
      /**
       * guuey#2858: the order the read walked, set beside `truncated` (a read
       * that holds every row has no left-out rows to place). `"desc"`: the read
       * plane served newest-first pages, so the rows left out are the OLDEST
       * and the newest row is held. `"asc"`: a read plane that predates the
       * order served ascending pages, so the rows left out are the NEWEST.
       * Absent beside `truncated` (a loader that does not say) reads as
       * `"asc"`: nothing proves the newest row is held.
       */
      order?: "desc" | "asc";
    }
  | {
      gone: true;
      /**
       * The status the read plane answered: 404 = the thread no longer exists (expired or deleted), 403 = it exists
       * under another owner. Optional: a loader that does not say is read as before (the hook keeps its notice).
       */
      status?: 403 | 404;
    };

/**
 * The agent ended this conversation: it takes no new message, and the next
 * send starts a new one. Read live from the closing turn and, on reopen, from
 * the transcript read.
 */
export interface ThreadClosed {
  /**
   * The machine-readable reason. A code-mode worker's own code arrives
   * prefixed `app:` (e.g. `app:CHAT_FULL`), apart from the platform's codes.
   */
  code: string;
  /** What the person reads, verbatim (the agent's own words). */
  message: string;
  /** When the conversation was ended (ISO), or null when the source did not say. */
  closedAt: string | null;
}

/**
 * Optional seam for rehydrating a chat transcript from a server-side read
 * after the persisted `threadId` hydrates (see `useAgentInvoke`'s mount
 * effect). Best-effort: a rejected `load` is logged and skipped, never
 * blocks chat.
 */
export interface AgentInvokeHistoryAdapter {
  /** Fetch the persisted transcript for a thread. `gone` = 403/404 (stale local id). */
  load(threadId: string): Promise<HistoryLoadResult>;
}

/** The host couplings the hook needs, injected by the consumer. */
export interface AgentInvokeAdapters {
  storage: ThreadIdStore;
  generateId: GenerateId;
  transport: InvokeTransport;
  /** Optional: rehydrate the transcript for a hydrated threadId. See {@link AgentInvokeHistoryAdapter}. */
  history?: AgentInvokeHistoryAdapter;
}

/** Tuning for the guuey#192 stall watchdog — see {@link UseAgentInvokeOptions.stallRecovery}. */
export interface StallRecoveryOptions {
  /**
   * Byte-inactivity window (ms) before a history probe fires. Armed with
   * {@link preFirstByteWindowMs} at turn start, re-armed with THIS window by
   * every received chunk. Default 25000.
   */
  windowMs?: number;
  /**
   * The PRE-first-byte window (ms) — guuey#409: a turn that never receives
   * ANY byte (an invoke-rail death upstream of the pod, or an in-pod
   * pre-spawn hang) previously showed "Thinking…" forever with no error
   * item; this window bounds it. Much longer than `windowMs` on purpose —
   * the transport legitimately spends time before the first byte under its
   * two budgets (`withColdStartRetry`): the cold-start budget (about 14–30 s
   * by default) and the wake budget for a sleeping app. They run back to
   * back, but the wake budget (`WAKE_BUDGET_MS`, 90 s) is counted from the
   * turn's start, so the cold-start waits before it come out of it; the
   * window's default leaves room on top for the requests and one capacity
   * wait at the pod's usual hint (a test composes that worst case).
   * Default 120000.
   */
  preFirstByteWindowMs?: number;
  /**
   * Fruitless probes (history shows the turn still in flight, or no probe is
   * possible) before the turn fails with `CLIENT_ERROR_CODES.STREAM_STALLED`.
   * Any received byte resets the count. Default 4.
   */
  probeAttempts?: number;
}


/**
 * Where the user is standing (guuey#524): the embedding page, as the host
 * knows it. `path` + `title` only by design — nothing scraped; `context` is
 * an optional short host-declared line (the pod caps it server-side).
 */
export interface PageContext {
  /**
   * The visitor's page (guuey#524). Optional since guuey#1105: a context may
   * carry only `hostOrigin` — the widget page sends the embedder's origin
   * from the INIT message before (or without) any `page` call. The pod
   * frames path/title/context for the model only when `path` is present.
   */
  path?: string;
  title?: string;
  context?: string;
  /**
   * The host page's ORIGIN as the widget page saw it (guuey#1068 leg 3): the
   * browser-stamped `event.origin` of the host's `page` message, forwarded by
   * the widget page verbatim — never typed by the host. Session attribution
   * only: the pod stamps the session's surface from it (believed only when
   * the invoke itself comes from a first-party origin) and never frames it
   * for the model. Additive; a host page without a widget never sets it.
   */
  hostOrigin?: string;
}
export interface UseAgentInvokeOptions {
  /** Pod base URL (with or without a trailing `/agent/invoke`). Chat is disabled when null. */
  endpointUrl: string | null;
  /** Owning app id — namespaces the persisted threadId. */
  appId?: string;
  /** Platform host couplings (storage / crypto / transport). */
  adapters: AgentInvokeAdapters;
  /**
   * Opt-in: ALSO fold the full AgJSON (silver-mode) stream into a
   * block-preserving transcript exposed as {@link UseAgentInvokeReturn.reduceResult},
   * alongside the always-on flat text surface. Off by default; when off the
   * reducer is never constructed and the text behaviour is byte-identical.
   */
  preserveBlocks?: boolean;
  /**
   * The AgJSON client capabilities advertised on every invoke body (spec §3
   * `AgClientCapabilities`, guuey#207). The pod reads them to decide what it
   * may ask: today it declares consent `grantModes` (the three-mode profile
   * grant the `@guuey/chat` card renders) ONLY to a client that advertised
   * `hitl.grantModes` — a client that cannot render the decision surface is
   * simply not asked. Default: when {@link preserveBlocks} is on,
   * `{ hitl: { ask: true, grantModes: true } }` (a block-preserving consumer
   * folds the paused turn the ask rides on — the kit's exact path); when off,
   * nothing is advertised. Pass an explicit object to override either way.
   */
  capabilities?: AgClientCapabilities;
  /**
  /**
   * The host PAGE the user is viewing (guuey#524 v1 — the page-aware
   * ephemeral turn): URL path + title, plus an optional short host-declared
   * context string. Sent on the invoke body per turn; read at send time, so
   * an SPA host updates it on route change and the next turn carries the
   * new page. TRUST LIVES POD-SIDE, none here: the pod frames this as
   * UNTRUSTED page content into the model input for that turn only, flags
   * the turn `pageContextPresent` (never client-claimed), and switches the
   * durable sinks off for it (memory/profile/fold/home — the pass-3
   * ephemeral-turn contract). The client's only job is carriage.
   */
  pageContext?: PageContext;
  /**
   * The agent-mode PIN for this surface (guuey#527/#566 — the guest/auth
   * axis). Selection is SERVER-DERIVED from the caller's REAL auth state;
   * this param only pins WITHIN permission: an authed caller may pin
   * `"guest"` (preview-as-visitor), a guest pinning `"auth"` is clamped
   * server-side, and an unrecognized key is ignored — all fail-soft, an
   * embed never breaks. Absent = pure derivation. Modes are subset-only
   * voice overlays, never added privilege.
   */
  mode?: string;
  /**
   * Stall recovery for a half-dead stream (guuey#192). A connection that dies
   * WITHOUT erroring (TCP alive, zero bytes, no `done`) would otherwise leave
   * the turn suspended forever — a frozen cursor while the backend may have
   * completed and persisted the reply. On by default; `false` restores the
   * old hang-forever behaviour; an object tunes the window/attempts. Armed
   * only after the first byte; probes are non-destructive (they read history
   * WITHOUT touching the live stream) and adopt the finished reply from the
   * history adapter when it is already persisted — see the watchdog notes in
   * `useAgentInvoke`.
   */
  stallRecovery?: false | StallRecoveryOptions;
  /**
   * Optional external abort authority (guuey#186 Gap 4): a host lifecycle —
   * route change, dialog close, screen unmount — that must be able to stop
   * an in-flight turn without holding the hook's own `abort()`. Composed
   * with (never replacing) the hook's internal per-turn controller: when
   * this signal aborts, the current turn aborts exactly as `abort()` would;
   * the hook's `abort()`/`reset()` keep working regardless. Already-aborted
   * at send time means the send is refused before any request is made. The
   * signal may span many turns — each send observes its CURRENT state.
   */
  signal?: AbortSignal;
}

/**
 * The per-turn lifecycle (guuey#91), derived ENTIRELY from frames the pod
 * already emits — no protocol addition:
 *
 *  - `ready`      — no turn in flight (initial, after `done`/failure/abort).
 *  - `connecting` — `send()` fired, no `session` frame yet. With
 *    scale-to-zero pods this phase can span a cold start, so hosts typically
 *    swap to "waking your agent" copy after a few seconds.
 *  - `thinking`   — the pod is awake and the turn is running, but no text is
 *    flowing and no tool is announced (between `session` and the first
 *    content, and between a `tool.done` and whatever follows it).
 *  - `using-tool` — a `tool.start` frame arrived; {@link UseAgentInvokeReturn.activeTool}
 *    carries the wire tool name until the matching `tool.done`.
 *  - `responding` — assistant text is arriving (`text.start`/`text.delta`
 *    silver frames, or bypass text/assistant frames).
 *
 * Failure keeps its own channel ({@link UseAgentInvokeReturn.error} +
 * {@link UseAgentInvokeReturn.errorCode}) — there is deliberately no `error`
 * status: after any terminal outcome the status returns to `ready` so the
 * composer re-enables.
 *
 * There is likewise no `retrying` state. `fetchStreamTransport` retries a
 * capacity refusal (`POD_SATURATED`, `WORKER_POD_RESOURCE_EXHAUSTED`) by itself, but that happens before any frame is
 * yielded, so the turn stays in `connecting` for the backoff and the hook never
 * learns it happened. This union describes the POD's turn lifecycle; transport
 * plumbing does not belong in it.
 */
export type AgentInvokeStatus = "ready" | "connecting" | "thinking" | "using-tool" | "responding";

/** One live user turn's send state ({@link UseAgentInvokeReturn.sendStates}); absent = sent. */
export type SendState = "sending" | "waiting" | "failed";

/** A waiting message the reader took back ({@link UseAgentInvokeReturn.abort}, `cancelWaiting`): its words, for the composer. */
export interface WithdrawnSend {
  clientMessageId: string;
  text: string;
}

export interface UseAgentInvokeReturn {
  messages: AgentMessage[];
  /**
   * Send one turn. `opts` is for a card tap's turn (guuey#2031): the id the
   * host already draws the tap under, and the tap's own words. An ordinary
   * send passes nothing.
   */
  send: (input: string, opts?: SendOptions) => Promise<void>;
  /**
   * A fresh client-message id from the host's own generator (the injected
   * {@link AgentInvokeAdapters.generateId}), for a host that must name a turn
   * before it sends it (a pending tap row, guuey#2031); pass it back as
   * {@link SendOptions.clientMessageId}.
   */
  newClientMessageId: () => string;
  /** The per-turn lifecycle — see {@link AgentInvokeStatus}. Anything other
   *  than `ready` means a turn is in flight (the old `isStreaming === true`). */
  status: AgentInvokeStatus;
  /** The active tool's wire name while `status === 'using-tool'`, else null. */
  activeTool: string | null;
  error: string | null;
  /**
   * The pod's wire code for the failure in {@link error}, when it carried one
   * — `QUOTA_EXCEEDED`, `POD_SATURATED`, `GUEST_ACCESS_DISABLED`, … (see
   * `AGENT_ERROR_CODES`, and branch on those constants rather than re-typing
   * the literals). `null` when there is no error, or when the failure had no
   * code: a network drop, a host-adapter throw, or an `event: error` frame
   * without one.
   *
   * Both failure channels feed it — the pre-stream refusal (thrown as
   * `AgentResponseError`) and the in-band `event: error` frame — because the
   * two carry the SAME vocabulary; a consumer branches once, not per channel.
   * Set and cleared in lockstep with {@link error}: a new `send()`, `reset()`,
   * or an app switch clears both.
   *
   * It is a `string`, not the `AgentErrorCode` union: the pod may ship a new
   * code before a consumer upgrades this SDK, and a narrowed type would make
   * that unrepresentable rather than merely unhandled. Some codes are
   * client-originated rather than pod wire codes (see `CLIENT_ERROR_CODES`):
   * `STREAM_STALLED` when the guuey#192 stall watchdog gives up,
   * `STREAM_TRUNCATED` when the stream closed without `done` and history did
   * not hold the reply, `THREAD_HISTORY_UNAVAILABLE` for a refused
   * history read, and `WAKE_TIMED_OUT` when a sleeping app did not wake
   * within the wake budget.
   */
  errorCode: string | null;
  /**
   * Whether the last turn's `turnContext` reached the agent: `true` when its Router acknowledged it as delivered,
   * `false` when it said ignored or said nothing (every older Router says nothing), and `null` when the turn carried no
   * context. The send never fails over it; on `false` the hook also logs one console warning.
   */
  turnContextDelivered: boolean | null;
  /**
   * The agent ended this conversation ({@link ThreadClosed}), or null while
   * it is open. Set by the closing turn (its `event: error`, which also sets
   * {@link error} to the agent's message and {@link errorCode} to the
   * `app:<CODE>` code, and its `done`) and on reopen by the transcript read.
   * A host shows its "this conversation has ended" state from it. The next
   * `send()` starts a NEW conversation (no `threadId` is sent, and the field
   * clears); the transcript on screen is kept, so a host that wants a clean
   * slate calls `reset()`, which also clears it, as does an app switch.
   */
  threadClosed: ThreadClosed | null;
  threadId: string | null;
  /**
   * Stop (the queue wire's one Stop): close every request this hook has open. The running turn stops and keeps its
   * partial text, as before. Each message still WAITING for its turn (sent while another was running, and neither
   * started nor merged) leaves the transcript and is returned, so the host puts its words back in the composer.
   * Another device's waiting messages are not touched. Returns `[]` when nothing was waiting.
   */
  abort: () => readonly WithdrawnSend[];
  /**
   * Stop for a host with no composer of its own (a page whose input lives in the host page): the running turn stops
   * exactly as with {@link abort}, but each message still waiting for its turn STAYS in the transcript, as a send that
   * did not run (failed, with the not-run line, and Retry sends the same message again). Nothing is taken back.
   */
  abortKeepingWaiting: () => void;
  /**
   * Cancel one waiting message (its bubble's Cancel, and the first half of its Edit: the host puts the returned
   * words in the composer, and the reader's next send goes at the end). Returns `null`, and changes nothing, once the
   * message is locked: its turn started (`session`) or it was answered with others (`done` with `merged`). A cancel
   * can still lose to the server starting the turn at that moment; history is then the truth.
   */
  cancelWaiting: (clientMessageId: string) => WithdrawnSend | null;
  reset: () => void;
  /**
   * The folded AgJSON transcript, or `null`.
   *
   * Contract — **null-until-first-valid-AgEvent** (the documented choice for
   * the ambiguous "which protocol?" case; see {@link UseAgentInvokeOptions.preserveBlocks}):
   *
   *  - `null` whenever `preserveBlocks` is off (the reducer is never built);
   *  - when `preserveBlocks` is on, `null` UNTIL the per-conversation `Reducer`
   *    has folded at least one VALID AgEvent, then the reducer's live
   *    `result()` snapshot (a fresh object on each fold, so it re-renders).
   *
   * The hook cannot know a priori whether the pod is in silver or bypass mode.
   * In **bypass mode** the `message` frames are SDKMessage shapes that never
   * validate as AgEvents, so nothing folds and `reduceResult` stays `null` for
   * the whole conversation — the reducer only makes sense for silver AgJSON
   * frames. `reset()` returns it to `null`, and so does an adoption whose
   * history cannot be tied to every live send (guuey#2445: history's rows then
   * draw the whole conversation, and the next valid AgEvent starts a new
   * fold). History rehydrate does NOT populate
   * it — persisted cards surface via {@link historyCards} instead (Task 4), so
   * a snapshot never has to be lied back into the live reducer.
   */
  reduceResult: AgReduceResult | null;
  /**
   * Persisted generative-UI cards rehydrated from thread history, ascending by
   * `seq`. Empty (`[]`) unless the injected history adapter opted into cards
   * (`fetchThreadHistory({ includeCards: true })`) AND the rehydrate seeded a
   * transcript. Independent of {@link reduceResult}: `reduceResult` is the
   * LIVE turn's fold, `historyCards` is the persisted PRIOR turns' cards — a
   * block-preserving renderer interleaves both (and {@link messages}) by `seq`.
   * `reset()` clears it back to `[]`.
   */
  historyCards: HistoryCard[];
  /**
   * guuey#2858: the transcript history seeded (or a recovery adopted) does not
   * hold the OLDEST rows of the conversation: the read stopped at its page cap
   * on a newest-first walk (`HistoryLoadResult.truncated` with `order:
   * "desc"`). A renderer says so above the earliest message it draws. `false`
   * otherwise (a truncated ascending read left out the newest rows, not the
   * earliest), and after `reset()` or an app switch.
   */
  historyTruncated: boolean;
  /**
   * guuey#2487: tool results with no UI resource rehydrated from thread
   * history (an in-process tool's `structuredContent`, or its text alone),
   * ascending by `seq`. No card stands for these, so a host that drew from one
   * live matches it by `toolName` and draws it again. Empty (`[]`) unless the
   * injected history adapter opted in (`createWebAdapters({ includeToolResults:
   * true })`, or `fetchThreadHistory({ includeToolResults: true })` in a host's
   * own adapter) AND the read plane served them. The kit draws nothing for
   * them. `reset()` and an app switch clear it back to `[]`.
   */
  historyToolResults: HistoryToolResult[];
  /**
   * guuey#2388: the stored tool calls rehydrated from thread history,
   * ascending by `seq`, so a renderer can draw the tool rows the live session
   * drew. `null` unless the injected history adapter asked for them
   * (`createWebAdapters`, on by default; `fetchThreadHistory({
   * includeToolCalls: true })` in a host's own adapter) AND every page of the
   * read honoured the ask: `null` means draw no tool rows. `[]` is an
   * honoured read with no calls. `reset()` and an app switch clear it back to
   * `null`.
   */
  historyToolCalls: HistoryToolCall[] | null;
  /**
   * The latest cross-app profile LINK invite the pod asked for on THIS
   * conversation, or `null`. Set from a well-formed `profile-link-needed`
   * SSE event (see {@link ProfileLinkRequest}); malformed payloads are
   * dropped and leave the field untouched. `reset()` and an app switch clear
   * it back to `null`. Consumers that never render a link prompt simply
   * ignore this field. Distinct from consent (an AgJSON `hitl.ask` in the
   * fold, guuey#207): this one invites an UNLINKED byo user to link their
   * account; consent asks an already-linked user to grant an app
   * read/read-write access.
   */
  profileLinkRequest: ProfileLinkRequest | null;
  /** Dismiss the pending {@link profileLinkRequest} (back to `null`). */
  clearProfileLinkRequest: () => void;
  /**
   * The LAST turn ended by user abort (`abort()` or the external signal) —
   * the transcript renderer's R1 aborted-partial + "Stopped." signal.
   * Distinct from the #192 watchdog's internal stream abort, which never
   * sets it. Cleared by the next `send()` and by `reset()`.
   */
  aborted: boolean;
  /**
   * The LAST turn was ADOPTED from persisted history, by the guuey#192 stall
   * watchdog or by the one probe after a stream that closed without `done`
   * (the reply was already durably written; the dead stream was discarded). Presentation contract: calm surfaces render an adopted turn
   * identically to a streamed one; debug surfaces may mark it. Cleared by
   * the next `send()` and by `reset()`.
   */
  adopted: boolean;
  /**
   * The optimistic-send lifecycle, keyed by each live user turn's
   * `clientMessageId` (see {@link AgentMessage.clientMessageId}):
   * `"sending"` until the pod's `session` frame admits the turn, `"waiting"`
   * while the message waits behind a reply still running (the server queued
   * it, or an older server refused it as busy and the hook holds it until the
   * reply ends), `"failed"` when the turn errored BEFORE admission (the
   * message never reached the agent — the R0 failed-to-send state with its
   * retry affordance). Entries for admitted turns, and for messages answered
   * together with a later one (`done` with `merged`), are removed (absent =
   * sent). `reset()` clears it.
   */
  sendStates: Readonly<Record<string, SendState>>;
  /**
   * The input kinds (guuey#2549) the agent offered on the latest turn's
   * `session` frame, or `null` before any turn of this app was admitted. A
   * HINT for a host's UI (whether to offer a send without words): the offer
   * can change between turns (a restart, another replica, an agent that has
   * not yet declared it), so the runtime still judges every turn and
   * {@link SendOptions.inputKind} is never refused locally. Cleared by an app
   * switch; kept by `reset()`, which starts a new conversation with the same
   * agent.
   */
  acceptedInputKinds: readonly InputKind[] | null;
  /**
   * The user part kinds the agent listed on the latest turn's `session` frame
   * (`accepts.partKinds`), or `null` before any turn of this app was
   * admitted. A HINT for a host's UI only (which pickers to offer): it never
   * gates a send ({@link SendOptions.parts} is judged on size and shape, and
   * the runtime's per-turn acknowledgement is the one word on a kind). Cleared
   * by an app switch; kept by `reset()`.
   */
  acceptedPartKinds: readonly UserPartKind[] | null;
}
