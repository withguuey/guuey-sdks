/**
 * Row shapes + the persistence port — the storage-agnostic half of the
 * thread contract (guuey#107, extracted from the hosted runtime's
 * thread-store so ejected/self-hosted agents share ONE session model).
 *
 * A binding implements {@link ThreadPersistencePort} against its store
 * (guuey's hosted runtime binds DynamoDB; `InMemoryThreadPersistence`
 * ships here for dev/tests) and runs the exported contract suite
 * (`@guuey/threads/testing`) so "works in-memory" and "works on the real
 * thing" are the same mechanical guarantee — the `@guuey/state` pattern.
 */
import type { AgMemoryRecord, JsonValue } from "@silverprotocol/core";
import type { TapLabels } from "@guuey/mcp-apps-host/narrowing";
import type { TitleWrite, TitleWriteResult } from "./title.js";
import { INPUT_KINDS, type InputKind } from "@guuey/worker/input-kinds";

/**
 * guuey#2549: what a user turn's content rides on when its text is empty. From `@guuey/worker`'s
 * `INPUT_KINDS` (`@guuey/worker/input-kinds`, the one list, guuey#2877), under this package's names.
 */
export { INPUT_KINDS as THREAD_INPUT_KINDS } from "@guuey/worker/input-kinds";
export type ThreadInputKind = InputKind;

/**
 * The reader contract for a stored row's `inputKind`: a known kind, or
 * undefined for anything else (absent, malformed, a kind this release does not
 * know). Never throws: a stored row is read across a rolling release.
 */
export function readThreadInputKind(raw: unknown): ThreadInputKind | undefined {
  return INPUT_KINDS.find((kind) => kind === raw);
}

export type ThreadMessageRole = "user" | "agent" | "system";
export type ThreadMessageKind = "text" | "card" | "event";
/**
 * How a user turn was started: a gesture on a card (`card_action`), a
 * suggested-prompt chip (`chip`), or typed input (`typed`). Stamped by the
 * runtime on user rows; absent on rows written before the stamp existed.
 */
export type TurnOrigin = "card_action" | "chip" | "typed";
/**
 * The kind of client that sent a user turn, from its User-Agent at request
 * time (the agent string is never stored): the hosting operator's own
 * automated clients, such as health checks and smoke tests (`operator`); a
 * third-party crawler or automated client (`bot`); or anything else
 * (`browser`).
 */
export type ClientClass = "operator" | "bot" | "browser";

export interface ThreadRow {
  id: string;
  userId: string;
  appId: string;
  servingRegion: string;
  title: string;
  status: string;
  pinned: boolean;
  /** Monotonic seq counter — bumped atomically on each append. */
  lastSeq: number;
  lastMessageAt: string;
  lastMessagePreview: string;
  /**
   * The seq of the message {@link lastMessagePreview} was taken from, written
   * in the same atomic update. Optional: rows an older writer wrote carry
   * none, and a reader treats that as "source unknown" (`readableThreadPreview`, `seal.ts`).
   */
  lastMessagePreviewSeq?: number;
  /**
   * `previewDigest(lastMessagePreview)` (`seal.ts`), written in the same update
   * as the preview and its seq. It binds the seq to the text, so a preview an
   * older writer replaced (leaving the previous seq) reads as "source unknown".
   */
  lastMessagePreviewDigest?: string;
  /**
   * The thread's seal intervals: the messages the app's operator may not
   * read. Absent on every thread no seal was ever written for (a legacy,
   * wholly readable thread). Read only through `readSealState` (`seal.ts`),
   * never trusted as stored.
   *
   * Typed as stored, not as {@link SealInterval}[]: a binding hands the stored
   * attribute on unchanged, and one this release cannot read must still reach
   * `readSealState`, which reads it as wholly sealed (fail closed). A writer
   * writes {@link SealInterval}[]; a reader gets intervals only from
   * `readSealState` / `threadSealState`.
   */
  sealIntervals?: unknown;
  /**
   * The conversation was ended for a reason (a worker asked for it, e.g. a
   * per-conversation limit): it takes no new message, and a client that sends
   * on it starts a new conversation. All three are written together, once,
   * and never cleared. `closedCode` is the machine-readable reason (a
   * worker's code arrives prefixed `app:`), `closedMessage` what the person
   * reads, `closedAt` when (ISO). Absent on every open thread and on every
   * row written before closing existed. Read through `threadClosure`
   * (`closed.ts`). Separate from {@link status}: an archived thread may also
   * be closed.
   */
  closedCode?: string;
  closedMessage?: string;
  closedAt?: string;
  /**
   * An erase of the thread is under way (ISO, stamped by the platform's
   * eraser before it deletes anything). No write extends or titles a thread
   * that carries it. Absent on every thread not being erased.
   */
  erasingAt?: string;
  /**
   * Where {@link title} came from (guuey#2612): `default` (the minted
   * constant), `generated` (the titler) or `set` (the app or its person).
   * Stored as a plain string and read only through `readThreadTitleSource` /
   * `readThreadTitle` (`title.ts`): absent or unknown reads as `default`.
   */
  titleSource?: string;
  /** When {@link title} last changed (ISO): the field a list compares to notice a new title. */
  titleUpdatedAt?: string;
  /**
   * The last title checkpoint CLAIMED: the claim writes it before any model
   * call, so while it stands a checkpoint gets at most one call. Removed by an
   * unpin that finds no generated title, so the next turn may generate again;
   * that reopens the checkpoint for one more claim (each spends an attempt).
   */
  titleCheckedSeq?: number;
  /** Model calls claimed in the thread's lifetime, whatever their outcome (`TITLE_MAX_ATTEMPTS`). */
  titleAttempts?: number;
  /** Titles generated in the thread's lifetime (`TITLE_MAX_GENERATIONS`). */
  titleGenerations?: number;
  /** The highest message seq the current generated title was built from. */
  titleSourceSeq?: number;
  /**
   * The checkpoint whose claim the last record consumed: a record lands only
   * while it differs from the claimed checkpoint, so one claim yields at most
   * one generation (a retried write never counts twice). A record names its
   * checkpoint, not its claimant: after an unpin reopens a checkpoint, the
   * first record for it to land consumes the new claim, whichever call wrote it.
   */
  titleRecordedSeq?: number;
  /** The last generated title, kept so an unpin can restore it. */
  generatedTitle?: string;
  /** The locale hint the last generated title was written for. */
  titleLanguage?: string;
  threadMode: string;
  createdAt: string;
  updatedAt: string;
}

/** Why and when a conversation was ended (see {@link ThreadRow.closedAt}). */
export interface ThreadClosure {
  code: string;
  message: string;
  /** ISO timestamp. */
  at: string;
}

/**
 * One sealed stretch of a thread: the messages from `fromSeq` to `toSeq`, both
 * inclusive. No `toSeq` means the interval is still open, so it also covers
 * every message written after `fromSeq`.
 */
export interface SealInterval {
  fromSeq: number;
  toSeq?: number;
}

/**
 * The human-handoff event payload (guuey#552 §3.2): the MACHINE half of a
 * `kind:'event'` handoff row — the notify Lambda's stream filter reads
 * `event.type === 'handoff'` and the fields below; the human half is the
 * row's `text`. `question` is untrusted visitor content — consumers quote,
 * truncate, and never interpolate it into anything executable.
 */
export interface HandoffEvent {
  type: "handoff";
  question: string;
  contactEmail?: string;
  contactName?: string;
  /**
   * The rep's conversation summary (guuey#1510) — what the visitor wanted,
   * what was answered, what is still open — as the tool recorded it (≤ 1200
   * chars). Optional both ways: rows written before it carry none, and every
   * reader treats absence as "no summary" (the rolling-release rule).
   * Agent-written text ABOUT untrusted visitor content — quote and
   * truncate, never interpolate.
   */
  summary?: string;
}

/**
 * A conversation report (guuey#1511 §8.8 / guuey#1532) — the MACHINE half of
 * a `kind:'event'` report row, written by the platform's report door when
 * the email reporter's `report_conversation` tool is called (by a hook run
 * at the end of a conversation, or by the rep). `summary` is AGENT-WRITTEN
 * text about untrusted visitor content, `contact*` visitor-typed —
 * consumers quote, truncate, never interpolate. The notify Lambda mails the
 * app's configured recipients from the stream on `event.type === 'report'`.
 */
export interface ReportEvent {
  type: "report";
  /** ≤ 1200 chars — what the visitor wanted, what was answered, what is open. */
  summary: string;
  wantedHuman?: boolean;
  contactEmail?: string;
  contactName?: string;
  /** The principal that recorded it (`sub` of the caller's federation token: a hook principal `hook:<appId>` or an end-user id). */
  reportedBy: string;
}

/**
 * The typed payload on a `kind:'event'` row (guuey#552) — a discriminated
 * union on `type`. Future event kinds EXTEND THIS UNION (never a loose
 * `{type: string}` bag — the union IS the shared contract between the pod's
 * fold-seam writer, the platform's report door and every raw-DDB stream
 * reader). Readers treat an unknown `type` as "not mine" (N−1).
 */
export type ThreadMessageEvent = HandoffEvent | ReportEvent;

export interface ThreadMessageRow {
  threadId: string;
  seq: number;
  userId: string;
  clientMessageId: string;
  at: string;
  kind: ThreadMessageKind;
  authorRole: ThreadMessageRole;
  text?: string;
  content?: unknown;
  /** Verbatim `AgArtifact` stored on kind='card' rows. */
  cardSnapshot?: unknown;
  /**
   * The producing tool's RAW wire name on kind='card' rows (guuey#402) —
   * resolved at fold time from the paired `tool-call` block, which is the
   * only place the name rides (the tool-RESULT block carries just the
   * `toolCallId`). Raw on purpose: humanization is the kit's #307 voice
   * layer, one owner. Absent on pre-enabler rows and when the producing
   * call is not in the fold — readers fall back, never invent.
   */
  toolName?: string;
  /** `AgTurnRecord` stored on agent-fold rows for context recovery. */
  aiContext?: unknown;
  /**
   * guuey#524 (pass-3 correction 3): the message persisted from a
   * PAGE-AWARE turn — content that may derive from untrusted host-page
   * context. Stamped by the pod's direct write at persist time, NEVER
   * client-claimed. The one-hop history-carry residual is disclosed by
   * design: these rows DO ride into later turns' conversation history;
   * this flag is what lets read-side policy see them coming. Absent on
   * every row written before the flag existed (absent == trusted-origin).
   */
  untrustedOrigin?: boolean;
  /**
   * guuey#552: the typed payload on `kind:'event'` rows (the DDB schema
   * field existed — `backend/amplify/data/threads.ts` `event: a.json()` —
   * the row types never carried it). Absent on every non-event row.
   */
  event?: ThreadMessageEvent;
  /** On a user row: how the turn was started. Absent on older rows. */
  turnOrigin?: TurnOrigin;
  /**
   * guuey#2549: set on a user row whose `text` is empty because the turn's content rode on the
   * page context (`'context-only'`). The history replays it through the worker's one substitution,
   * so the model sees the same words on every later turn. Absent on every other row.
   */
  inputKind?: ThreadInputKind;
  /** On a `card_action` user row: the render session id of the card the gesture answered. */
  answeredCardSessionId?: string;
  /** On a user row: the sending client's class. Absent on older rows. */
  clientClass?: ClientClass;
  /**
   * On a card-action user row (guuey#2031): the tapped controls' own words,
   * one entry per tap the row stands for (`null` for a tap with none), as the
   * sending client resolved them. DISPLAY-ONLY: `text` and `content` stay the
   * directive the doorbell sent, and no model path reads this. Absent on rows
   * written before it existed and on every row whose turn had no labels;
   * readers read it through the reader contract (`readTapLabels`).
   */
  tapLabels?: TapLabels;
}

/** Latest-replace fold snapshot for a thread. */
export interface ThreadSnapshotRow {
  threadId: string;
  userId: string;
  /** AgReduceResult.state — opaque working blob. */
  workingState?: JsonValue;
  /**
   * The thread's memory records this runtime reads: `AgReduceResult.memory`
   * filtered to scope='thread'. A binding returns the readable view here, and
   * stored elements it could not read travel in {@link carriedThreadMemory}.
   */
  threadMemory: AgMemoryRecord[];
  /**
   * Stored thread-memory elements this runtime does not read or own: a record
   * written in a newer vocabulary (an unknown scope, a missing value) or of
   * another scope, verbatim and in stored order. A binding splits them off on
   * read (`splitStoredThreadMemory`) and joins them back into the one stored
   * array on write (`joinStoredThreadMemory`), so they are never dropped at
   * rest by a runtime that cannot read them. Absent = none.
   */
  carriedThreadMemory?: JsonValue[];
  lastTurnId?: string;
  /**
   * When the turn that wrote this snapshot STARTED, exactly as `Date.toISOString()` writes it, e.g.
   * `2026-10-01T00:00:00.000Z`: the hosted store refuses any other form. For a run that took follow-ups while it was
   * live, its first turn. An erase compares it with the time it was asked, so a turn that read the old memory cannot
   * bring it back. Absent = the writer did not say (`updatedAt` alone is known), never "just now".
   */
  turnStartedAt?: string;
  updatedAt: string;
}

/** A prior message loaded for context injection — narrow projection. */
export interface StoredHistoryMessage {
  seq: number;
  authorRole: ThreadMessageRole;
  kind: ThreadMessageKind;
  text: string | null;
  content: unknown;
  at: string;
  /** guuey#2549: carried from the row (see {@link ThreadMessageRow.inputKind}). */
  inputKind?: ThreadInputKind;
}

/**
 * A bound on the size of one stored `ThreadMessage` row, declared by a
 * binding whose store has an item-size limit. `bytesOf` measures a row the
 * way the store counts it; `maxBytes` is the most a row may measure. The
 * thread's snapshot row is planned against the same budget before a turn
 * writes any row (guuey#2120), so `bytesOf` measures a {@link ThreadSnapshotRow}
 * too (its stored form joins the two memory arrays into one, which is never
 * larger).
 * `numberFits`, when declared, says whether the store can hold a number as
 * written; a row carrying one it cannot is refused like an oversized row.
 * DynamoDB-backed bindings declare `DYNAMODB_ROW_BUDGET` (`item-size.ts`).
 */
export interface RowBudget {
  readonly maxBytes: number;
  bytesOf(row: ThreadMessageRow | ThreadSnapshotRow): number;
  numberFits?(n: number): boolean;
}

/**
 * The execution that may write a thread's rows (`turn-owner.ts`): an
 * execution id plus a fence number that only grows. Stored on the thread row
 * as `turnOwnerExecutionId` (string) and `turnOwnerFenceSeq` (number); a
 * claim replaces it, nothing clears it.
 */
export interface TurnOwner {
  readonly executionId: string;
  readonly fenceSeq: number;
}

/**
 * A claim's answer: `claimed` (the pair is now the owner, or already was),
 * `superseded` (a newer fence, or the same fence under another execution,
 * owns the thread; nothing changed) with the fence the thread stores, `gone`
 * (no thread, or a closed one). The stored owner's execution id is never
 * returned.
 */
export type ClaimTurnOwnerOutcome =
  | { readonly kind: "claimed" }
  | { readonly kind: "superseded"; readonly storedFenceSeq: number }
  | { readonly kind: "gone" };

/**
 * An operator evict's answer: `evicted` (the stored owner was exactly the
 * pair seen, and its execution id is now the evicted marker), `moved` (the
 * stored owner is no longer that pair: a newer claim won, or the thread was
 * already evicted; nothing changed), `gone` (no thread, or a closed one).
 */
export type EvictTurnOwnerOutcome = "evicted" | "moved" | "gone";

/**
 * What an idempotency lookup answers (`ThreadPersistence.findByClientMessageId`):
 * the row's identity and its seq, and nothing of its content. A dedupe reads
 * only `seq`; `at` stays so a row read off the HTTP wire by an older client
 * (which requires it) still reads as found. A binding may hold more, but the
 * port promises only these.
 */
export type ClientMessageIdHit = Pick<ThreadMessageRow, "threadId" | "clientMessageId" | "seq" | "at">;

/**
 * The only surface {@link ThreadStore} needs from a backing store. Keep
 * implementations honest with the contract suite in
 * `@guuey/threads/testing`.
 */
export interface ThreadPersistencePort {
  /**
   * The store's bound on one message row, when it has one. {@link ThreadStore}
   * sizes every row of a turn against it before it writes any: an oversized
   * tool-call input is replaced by an explicit marker, and a turn that still
   * cannot fit is stored as one failure row (or refused), never written in
   * part. Absent: no bound, and rows are written exactly as mapped.
   */
  readonly rowBudget?: RowBudget;
  /**
   * Declared `true` by a binding that conditions a write on the `guard`
   * argument below and implements {@link claimTurnOwner}. A guarded write
   * lands only while the thread's stored owner is exactly the guard (both
   * values), and otherwise rejects with `TurnOwnerSupersededError`; a write
   * without a guard is never conditioned on the owner. Absent: the binding
   * cannot guard, and `ThreadStore` refuses to claim or to make a guarded view
   * over it (`TurnOwnerGuardUnsupportedError`), so a guard is never dropped
   * silently by a binding that ignores the extra argument.
   */
  readonly turnOwnerGuards?: true;
  /**
   * Make `owner` the thread's turn owner in one conditional write: `claimed`
   * when no owner is stored, the stored fence is lower, or the exact pair is
   * stored (a replay); `superseded` for a higher stored fence, or the same
   * fence under another execution id; `gone` for a missing or closed thread.
   * Rejects on a store failure.
   */
  claimTurnOwner?(threadId: string, owner: TurnOwner): Promise<ClaimTurnOwnerOutcome>;
  /**
   * An operator's reset of a STUCK owner, in one conditional write: when the
   * stored owner is exactly `seen`, replace its execution id with the evicted
   * marker (`TURN_OWNER_EVICTED_EXECUTION_ID`) and keep its fence. The old
   * holder's guarded writes are then refused, a stale fence still cannot
   * claim, and the next claim with a higher fence claims as usual. It never
   * clears the owner and never moves the fence, so it does not undo a fence
   * that went backwards. `evicted`, `moved` (the stored pair is not `seen`;
   * nothing changed) or `gone` (a missing or closed thread). Rejects on a
   * store failure.
   */
  evictTurnOwner?(threadId: string, seen: TurnOwner): Promise<EvictTurnOwnerOutcome>;
  /** Point-read a Thread by id; `undefined` when the row does not exist. */
  getThread(threadId: string): Promise<ThreadRow | undefined>;
  /**
   * Put a new Thread row (conditional create — must reject an existing id).
   * With `owner`, the row is born claimed by it, in the same write.
   */
  createThread(row: ThreadRow, owner?: TurnOwner): Promise<void>;
  /**
   * Atomically bump `lastSeq` (+ set `lastMessageAt`/`updatedAt`) on an
   * EXISTING Thread and return the NEW `lastSeq`. `preview: null`
   * allocates the seq WITHOUT touching `lastMessagePreview` (card rows and
   * text-less agent turns must not clobber the last real preview);
   * a string preview replaces it. On a closed thread
   * ({@link ThreadRow.closedAt}) it allocates nothing and rejects with
   * `ThreadClosedError`.
   */
  incrementSeq(threadId: string, preview: string | null, atIso: string, guard?: TurnOwner): Promise<number>;
  /**
   * Close an EXISTING thread: write the three closure fields
   * ({@link ThreadRow.closedAt}) in one conditional update that holds only
   * while the thread exists and is still open. `already_closed` when it was
   * closed before (the first closure is kept); rejects for a missing thread.
   * Optional: a binding without it cannot close a conversation
   * (`ThreadStore.closeThread` answers `unsupported`).
   */
  closeThread?(threadId: string, closure: ThreadClosure, guard?: TurnOwner): Promise<"closed" | "already_closed">;
  /**
   * Apply one title write (guuey#2612, {@link TitleWrite} in `title.ts`) as ONE
   * conditional update of the title attributes and `updatedAt` — never
   * `lastMessageAt`. `written` when its condition held, `refused` when it did
   * not (nothing changed; a missing thread refuses too). The conditions:
   *
   * - `claim`: the thread exists and is not being erased ({@link ThreadRow.erasingAt});
   *   its source is absent, `default` or `generated`; `titleCheckedSeq` is
   *   absent or below the checkpoint; `titleAttempts` and `titleGenerations`
   *   are below their caps; and it has no seal (no `sealIntervals`, or an
   *   empty list). It sets `titleCheckedSeq` to the checkpoint and adds one
   *   attempt, so a second claim at the same checkpoint refuses.
   * - `record`: `titleCheckedSeq` equals the checkpoint and `titleRecordedSeq`
   *   does not (the claim is not yet consumed), plus the claim's existence,
   *   erasing, source, generations and seal conditions. It sets the title,
   *   `generatedTitle`, source `generated`, `titleUpdatedAt`, `titleSourceSeq`,
   *   `titleRecordedSeq` (the checkpoint), `titleLanguage` (when given) and
   *   adds one generation, so a second record for one claim refuses.
   * - `set`: the thread exists, is not being erased, and `userId` is its owner. A string sets the
   *   title with source `set`; `null` restores `generatedTitle` with source
   *   `generated`, or, when there is none, the default title with source
   *   `default` and no `titleCheckedSeq`.
   *
   * Closed threads are titled like open ones. Optional: a binding without it
   * cannot title (`ThreadStore.writeTitle` answers `unsupported`).
   */
  writeTitle?(threadId: string, write: TitleWrite, guard?: TurnOwner): Promise<TitleWriteResult>;
  /** Put a ThreadMessage row (conditional — must reject a duplicate seq). */
  putMessage(row: ThreadMessageRow, guard?: TurnOwner): Promise<void>;
  /**
   * The newest min(`limit`, the thread's rows, this binding's own ceiling)
   * messages for a thread, returned seq-ASCending. A binding may cap one
   * answer (the HTTP binding's server answers at most 200 rows, fewer if its
   * byte cap binds first); an answer shorter than `limit` is the end of what
   * this binding gives, and `ThreadStore.loadHistory` stops reading there.
   */
  listRecentMessages(threadId: string, limit: number): Promise<ThreadMessageRow[]>;
  /**
   * Existing message by (clientMessageId, threadId) for idempotency dedup: the
   * row's identity and seq only ({@link ClientMessageIdHit}), never its content.
   */
  findByClientMessageId(
    threadId: string,
    clientMessageId: string,
  ): Promise<ClientMessageIdHit | undefined>;
  /** Point-read the thread's snapshot; undefined when none yet. */
  getSnapshot(threadId: string): Promise<ThreadSnapshotRow | undefined>;
  /** Upsert (full replace) the thread's snapshot row. */
  putSnapshot(row: ThreadSnapshotRow, guard?: TurnOwner): Promise<void>;
}
