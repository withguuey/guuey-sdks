/**
 * Guuey Worker Protocol v1 — the frozen, versioned types the Router and a Worker
 * exchange. Types ARE the protocol's source of truth (per-language SDKs derive
 * from these). See the north-star design §1.
 *
 *   Router → Worker  (fd 0 / stdin):  ControlMessage  (invoke | shutdown)
 *   Worker → Router  (fd 3):          WorkerEvent      (text | done | error | native | hello | suspend)
 *   stdout (1) + stderr (2):          the builder's own logs — not the protocol.
 */

/** v1 ≡ the worker-facing half of Guuey Router v1 (pinned via `runtime.router`). */
export const PROTOCOL_VERSION = "v1" as const;
export type ProtocolVersion = typeof PROTOCOL_VERSION;

/** A JSON value — the precise parse target for NDJSON control/event lines
 *  (NOT `unknown`: a parsed line has no static shape yet, but it IS JSON). */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type AuthMode = "anonymous" | "authenticated";
/** Router-vouched end-user identity (the Worker writes zero auth code). */
export interface Identity {
  userId: string;
  authMode: AuthMode;
}
/** The three GuueyFS layer mounts the Worker reads/writes. */
export interface Fs {
  app: string;
  home: string;
  session: string;
}
// guuey#2877: the input-kind list lives in ONE file, published on its own browser-safe subpath
// (`@guuey/worker/input-kinds`); the protocol re-exports it unchanged.
import type { AgBlock, AgSource } from "@silverprotocol/core";
import type { InputKind } from "./input-kinds.js";
export { INPUT_KINDS, isInputKind, inputKindCapability, type InputKind } from "./input-kinds.js";

export interface HistoryMessage {
  role: "user" | "agent";
  text: string;
  /** guuey#2549: set on a user turn whose text is empty because its content rode on {@link InputKind}. */
  inputKind?: InputKind;
}
/**
 * One prior-memory record pushed by value on the invoke (§1.4). A minimal,
 * dependency-free projection of the Router's `AgMemoryRecord` — the worker reads
 * only `key`/`value` for its `<thread_memory>` preamble. `value` is required
 * (the fold seeds it); `key` is optional (unkeyed records exist).
 */
export interface PriorMemoryRecord {
  key?: string;
  value: JsonValue;
}
/**
 * One app's section of the user's cross-app profile (cross-app-profile T7). The
 * Router reads every section it may recall (`readProfileSections`), resolves the
 * writing app's display `name` for provenance, and pushes them by value so the
 * worker renders them into the `<user_profile>` RECALL block. `app` is the
 * source app's display name (or a synthetic `""` for the truncation marker line,
 * whose `content` is the `[…omitted…]` note); `content` is the section body.
 * Minimal + dependency-free, mirroring {@link PriorMemoryRecord}.
 */
/** See {@link Invoke.firstImpression}. `contract` is protocol's `DataContract` as ggui returned it — opaque here, forwarded verbatim. */
export interface FirstImpressionPush {
  chipKey: string;
  intent: string;
  contract: JsonValue;
  blueprintId?: string;
  /**
   * protocol `BlueprintVariance` (guuey#1256) — present only for a
   * variance-named binding. ggui's exact-key match keys on `(contract,
   * variance)`, so the host sends it in `blueprintDraft.variance` to reach
   * the variance-named blueprint; absent = the default variant.
   */
  variance?: JsonValue;
}

export interface ProfileSection {
  app: string;
  content: string;
}
export type StopReason = "end_turn" | "max_turns" | "error";

// ── Router → Worker: the control stream (fd 0) ──────────────────────────────

/** Start a turn. Carries the pushed context (identity, fs, and the thread's
 *  recent history window; a resumed CLI session carries none, its saved session
 *  holds the transcript).
 *
 *  `priorMemory`/`priorState` are the §1.4 push-by-value context the worker
 *  renders into its system-prompt preamble (thread memory + working state).
 *  Both optional: an early-thread invoke carries neither. */
/**
 * guuey#901 — a `credential: 'oauth'` server's availability THIS turn, as the
 * pod's pre-turn preflight resolved it. Pushed by value like the rest of the
 * invoke context so the model's picture of what it can reach is the pod's,
 * not an inference from its own earlier answers (the failure this fixes: a
 * turn-1 "not connected" line in the history preamble anchored turn 2 into
 * saying it again with the tools in hand).
 */
export type McpAvailabilityState = "connected" | "needs_authorization" | "denied" | "unavailable";
export interface McpAvailability {
  /** The declared `mcpServers` key. */
  server: string;
  state: McpAvailabilityState;
}

export interface Invoke {
  type: "invoke";
  input: string;
  /**
   * guuey#2549: present only when `input` is empty because the turn's content rides elsewhere
   * ({@link InputKind}). Sent only to a worker whose hello declared {@link inputKindCapability}.
   */
  inputKind?: InputKind;
  identity: Identity;
  /**
   * The three layer mounts. NON-NULL on every turn (§1.4): real GuueyFS layers
   * when the pod has durable storage armed, the spec-default `/app`/`/home`/
   * `/session` mounts otherwise — so presence says nothing about whether the
   * layers are real. See {@link fsBound}.
   */
  fs: Fs;
  /**
   * Whether {@link fs} names REAL GuueyFS layers this turn (guuey#234): the
   * pod has `GUUEY_FS_BASE` armed by the operator and the Router resolved
   * per-session layer dirs under it — NOT the spec-default mounts, NOT the
   * federation-only ephemeral base the broker uses for credential files. THE
   * gate for a host's built-in file tools + shell (`@guuey/host`'s Claude
   * adapter: `tools: [Read, Write, Edit, Glob, Grep, Bash]` iff true). Absent/
   * false → the host is purely MCP-driven. Mirrors {@link memoryAttached}: a
   * pod-side signal threaded per invoke, never re-derived from `fs` presence
   * (the pre-#234 proxy that put Bash in EVERY no-code agent's catalog).
   */
  fsBound?: boolean;
  history: HistoryMessage[];
  /** Thread-scoped memory folded from prior turns (the `<thread_memory>` preamble). */
  priorMemory?: PriorMemoryRecord[];
  /** Prior working-state blob carried from the previous turn (the `<working_state>` preamble). */
  priorState?: JsonValue;
  /**
   * guuey#901 — per `credential: 'oauth'` server, whether its tools are
   * available this turn. Absent when the app declares no such server (the
   * common case — nothing is rendered); present with one entry per declared
   * OAuth server otherwise, `connected` ones included.
   */
  mcpAvailability?: McpAvailability[];
  /**
   * Content of the authenticated caller's persistent `MEMORY.md` file —
   * prompted memory's RECALL half (memory-mcp spec §4), read Router-side
   * BEFORE this invoke and pushed by value so recall never depends on the
   * model choosing to read a file. DISTINCT from `priorMemory`: that is
   * thread-scoped conversation memory folded from AgJSON (the persistence-
   * fold's `<thread_memory>` push); this is the user's own cross-session,
   * cross-thread memory file at `$GUUEY_HOME_DIR/memories/MEMORY.md`.
   * FRAMEWORK-BLIND as of memory-mcp T5: present for an authenticated caller
   * when the memory MCP child is attached this pod (the Router's
   * `recallUserMemory` gate — `authenticated && memoryAttached`, the single
   * producer and canonical statement of this invariant), for ANY framework
   * (all three renderers consume it as the RECALL block). Absent for an
   * anonymous caller (never read), a memory-off / pre-rollout pod, or — the
   * bootstrap case — an authenticated caller on an attached pod with no memory
   * file YET (turn one): {@link memoryAttached} is still true, so the SAVE
   * instruction still renders (save-only) even though this is absent.
   */
  userMemory?: string;
  /**
   * Whether the auto-injected memory MCP child booted with a ready port this
   * pod (memory-mcp T5) — the pod-boot constant the Router threads from
   * `SseServerOptions.memoryAttached`. When true, an AUTHENTICATED invoke has
   * the `save_memory` tool spliced (T4), so all three framework renderers emit
   * the SAVE instruction — independent of whether {@link userMemory} exists
   * (fixing the bootstrap gap: turn one, no file yet, the model must still be
   * told the tool exists). Absent/false → no memory tool → no SAVE instruction.
   * DISTINCT from {@link userMemory}, which gates only the RECALL block: the
   * SAVE gate is attachment, the RECALL gate is file presence.
   */
  memoryAttached?: boolean;
  /**
   * The resolved cross-app profile access for THIS invoke (cross-app-profile
   * T6/T7) — the Router's fail-closed grant check (`resolveProfileForInvoke`)
   * clamps the honored grant to the app's declared posture and threads the
   * result here. Present ONLY for an authenticated caller with a live grant;
   * absent → no profile surface this turn. Gates BOTH halves of the profile
   * system-prompt section across all three frameworks: the `save_profile` SAVE
   * instruction renders ONLY when this is `"read-write"` (a `"read"` grant has
   * no write tool to name), and the RECALL block renders whenever
   * {@link profileSections} is present. Kept as an inline literal (NOT imported
   * from `@guuey/config`) to keep this package dependency-free.
   */
  profileAccess?: "read" | "read-write";
  /**
   * The user's cross-app profile sections for the RECALL push
   * (cross-app-profile T7). Each entry is one writing-app's section (plus, when
   * older sections were dropped to fit the 64 KiB recall budget, a leading
   * marker entry with `app: ""`). Pushed by value like {@link priorMemory}; the
   * worker renders them into the `<user_profile>` block. Absent → nothing to
   * recall. Gated by {@link profileAccess} (never rendered for a guest / an
   * ungranted app).
   */
  profileSections?: ProfileSection[];
  /**
   * The first-impression push (guuey#1183): a pre-minted ggui blueprint is
   * BOUND for exactly this turn — the greeting on a thread's first turn, or a
   * suggestion chip whose text the visitor just sent. The Router selects it
   * from the app's binding (`GuueyApp.gguiBootstrap`, written by the platform's
   * bootstrap door) and pushes it by value; the host renders ONE system-prompt
   * section instructing the model to open the turn with `ggui_handshake`
   * carrying `intent` + `blueprintDraft.contract` (and `variance` when the
   * binding is variance-named — guuey#1256), so ggui's exact-key match serves
   * the bound row. Absent → nothing to render.
   * Gated by {@link gguiAttached} in every renderer (no rail, no instruction).
   */
  firstImpression?: FirstImpressionPush;
  /**
   * How many builder-provided reference files sit in the app layer's
   * `resources/` directory (`<fs.app>/resources`) this turn (guuey#456 B4).
   * The Router counts the directory at invoke-assembly time and writes the
   * field ONLY when the layers are REAL ({@link fsBound}) AND the count is
   * positive — an absent or empty directory (the normal state until the
   * builder uploads resources) rides NOTHING, mirroring {@link fsBound}'s
   * only-when-true pattern. Gates the host's framework-blind app-resources
   * system-prompt section (`@guuey/host`'s `renderResourcesSection`) on
   * `fsBound && resourceCount > 0` — the memory-mcp T5 lesson restated for
   * files: `fsBound` is the REAL "file tools are armed" signal, so the hint
   * can never name files the model has no tools to read. NOT auth-gated:
   * the app layer is shared, public-by-definition content.
   */
  resourceCount?: number;
  /**
   * Whether this turn's ggui generative-UI rail is actually ARMED (guuey#630)
   * — the Router writes it only when the ggui server's credential was WRITTEN
   * for this invoke (`run-seam`'s guuey#407 `gguiCredentialWritten`), not when
   * the snapshot merely declares one. Gates the host's framework-blind
   * generative-UI system-prompt section (`@guuey/host`'s
   * `renderGenerativeUiSection`) — the memory-mcp T5 lesson restated for
   * renders: gate on the REAL "the tool is dialable" signal, so the section
   * can never tell the model to draw a card on a turn with no rail to draw it
   * on. Absent for a `ggui: false` opt-out, a swapped-in non-ggui server, a
   * broker failure, or a no-layers turn. NOT auth-gated: rendering is not a
   * privileged surface — guests get cards too. Mirrors {@link memoryAttached}'s
   * only-when-true shape, so "no rail" is always the ABSENT field on the wire.
   */
  gguiAttached?: boolean;
  /**
   * The UI catalogs the client that sent this turn draws natively, as it
   * declared them (`capabilities.uiResources.catalogs`, e.g. `guuey.a2ui.v1`).
   * A Router passes them through without judging them, bounded by
   * `parseClientCatalogs` (client-catalogs.ts), the one rule this parse keeps
   * the field with and a Router is to write it with. Gates
   * the host's framework-blind A2UI section (`@guuey/host`'s
   * `drawsGuueyA2ui`) by membership alone, so no id is ever written into
   * the prompt. Written only when at least one id survives, so "this client
   * draws no catalog" is always the ABSENT field. An older worker ignores it
   * and renders no section; an older Router never writes it.
   */
  clientCatalogs?: readonly string[];
  /**
   * MCP tools the Router withholds from THIS turn's catalog, each named by its
   * server's key (the credential file's name) and the tool's own name. Every
   * framework removes them before the model sees the catalog: Claude through
   * `disallowedTools`, OpenAI through the server's `toolFilter`, ADK through the
   * toolset's predicate. `@guuey/host` applies it for the agents it runs; a
   * code-mode worker that builds its own MCP connections applies it itself
   * (`withheldToolNamesFor`, and `modelVisibleToolFilterFor` as an OpenAI
   * server's `toolFilter`). Written only when non-empty, so "the full catalog"
   * is always the ABSENT field.
   *
   * Today's one writer: when the client that opened the session turns every
   * view message into the next turn itself (it declared `ui-message-turn`),
   * the Router reads the view's messages for the model and withholds ggui's
   * `ggui_consume` long-poll. On an ordinary turn it is withheld, so a turn
   * that renders a view ends when the view is drawn instead of waiting on the
   * long-poll. On a turn a view message started, the Router first drains that
   * view's messages itself and hands the model what it read; it withholds the
   * tool only when that drain succeeded, since a second consume would wait on
   * an empty pipe. An older worker ignores the field and keeps the full
   * catalog.
   */
  withheldTools?: WithheldTool[];
  /**
   * The welcome card the Router already drew for this visitor, before the
   * worker was spawned: it called ggui itself with the app's bound greeting and
   * streamed the card as a turn of its own. The host renders ONE system-prompt
   * section telling the model the card is on screen (its heading, message and
   * options) and not to render it again. Written only when that card was drawn,
   * so "no card was drawn for you" is always the ABSENT field. An older worker
   * ignores it: its model is not told, and may draw a second greeting.
   */
  firstImpressionShown?: FirstImpressionShown;
  /**
   * The Router's offer to store a pause for THIS turn, up to
   * `maxEnvelopeBytes` of envelope. Present only when the Router can store one.
   * A worker that honours it announces {@link HOST_SUSPEND_CAPABILITY} in this
   * invoke's hello and may send one {@link SuspendEvent} before its terminal
   * event. A worker emits `suspend` ONLY on an invoke that carried this field:
   * an older Router has no `suspend` arm in its event parser and fails the turn
   * on one. {@link createSuspendWriter} enforces that rule; it returns no
   * writer without this field. An older worker ignores the field and never
   * pauses.
   */
  suspend?: InvokeSuspendOffer;
  /**
   * Continue a paused run instead of starting a fresh one: the envelope the
   * worker sent in its {@link SuspendEvent}, and one decision per pending ask.
   * The Router sends it only to a worker whose hello announces
   * {@link HOST_SUSPEND_CAPABILITY}, and refuses to continue a resume whose
   * hello does not. An older worker ignores the field and runs `input` as an
   * ordinary turn.
   */
  resume?: InvokeResume;
  /**
   * The Router's offer to end this conversation when the worker asks: present
   * only when the turn runs on a stored conversation the Router can close. A
   * worker may set {@link DoneEvent.endThread} only on an invoke that carried
   * it (`NativeEmit.endThread` answers `not_offered` otherwise). An older
   * worker ignores the field and never asks.
   */
  threadClose?: InvokeThreadCloseOffer;
  /**
   * The durable thread the Router resolved for this turn: the same id the
   * client receives in its `session` event. Present on a thread's first turn
   * too; absent on a stateless invoke. It is DATA, never authority: grants
   * scoped to a thread come only from signed claims the Router mints, so
   * knowing this id grants nothing. An older worker ignores the field.
   */
  threadId?: string;
  /**
   * The images the person attached to this turn, inline as base64, already
   * judged by the Router (an allowlisted image type, standard base64, within
   * the Router's per-image, per-turn and count caps). Present only when the
   * turn carries at least one. A worker that hands them to its model with
   * `input` announces {@link INVOKE_IMAGES_CAPABILITY} in this invoke's hello;
   * the Router tells the person's client the images were accepted only on that
   * word. An older worker ignores the field, runs `input` alone and announces
   * nothing, so the client refuses the turn instead of the images being
   * dropped in silence.
   */
  attachments?: InvokeImageAttachment[];
  /**
   * Thread resume (guuey#3407 B3): run this turn's Claude CLI session under the Router's id ({@link InvokeCliSession}).
   * Named apart from {@link resume}, which continues a paused run. An older host ignores it.
   */
  cliSession?: InvokeCliSession;
  /**
   * Context the person's app attached to THIS message (the client's `turnContext`), as content blocks: `text` blocks
   * only in v1 ({@link TURN_CONTEXT_BLOCK_TYPES}). Its trust is the person's own typed message: it is their data,
   * never the platform's and never an instruction. The Router sends it on every turn that carries it; a worker that
   * hands it to its model announces {@link TURN_CONTEXT_CAPABILITY} in its hello, and an older worker ignores it.
   * `anthropicUserContent` (and its OpenAI and Gemini twins) frames it as ONE `<message_context>` block just before
   * the turn's own text ({@link frameTurnContext}), so it is hashed, sent and kept with that message.
   */
  turnContext?: TurnContextBlock[];
  /**
   * The conversation's session context, set by the app's own server for the whole thread, on the turns the Router
   * delivers it: the first turn it is set, a turn after it changes, and a turn after it is withdrawn (`cleared`, no
   * text). A resumed session already holds the last delivery, so a turn without the field keeps it. A worker that
   * hands it to its model announces {@link SESSION_CONTEXT_CAPABILITY}; an older worker ignores it.
   */
  sessionContext?: InvokeSessionContext;
  /**
   * The person's message blocks other than its text and images (images stay on {@link attachments}, so a worker that
   * predates this field keeps its images): EVERY other kind the protocol admits, as the Router parsed it, never refused
   * by kind. A worker built on `@guuey/worker`'s helpers delivers every part, never silently: the media kinds
   * ({@link MEDIA_PART_TYPES}) natively where the model API takes them, otherwise as a stored file; the structured and
   * agent-only kinds as stored JSON or text files; a link (`resource-link`, or a media part whose source is still a URL
   * or an upload the Router has not resolved yet) as a line of ONE `<message_files>` note, never fetched. Each part's
   * outcome rides the hello's `parts`. An older worker ignores the field and announces nothing.
   */
  parts?: InvokePart[];
}
/** The media kinds of {@link Invoke.parts}: the only ones a model API may take natively. */
export const MEDIA_PART_TYPES = ["audio", "file", "document"] as const;
export type MediaPartType = (typeof MEDIA_PART_TYPES)[number];
/** The user-content kinds of {@link Invoke.parts} beyond media: delivered as a stored file or a note line. */
export const STRUCTURED_PART_TYPES = ["resource", "resource-link", "data", "code", "search-result"] as const;
/**
 * The kinds a person's message may carry that are NOT user content: delivered INERT, as a stored JSON file the note
 * labels client-supplied, and NEVER as the framework's own block, whatever a hello declares.
 */
export const AGENT_ONLY_PART_TYPES = ["tool-call", "tool-result", "code-result", "reasoning", "compaction", "provider-raw"] as const;
/** Every kind {@link Invoke.parts} carries: the protocol's block kinds other than `text` and `image`. */
export const INVOKE_PART_TYPES = [...MEDIA_PART_TYPES, ...STRUCTURED_PART_TYPES, ...AGENT_ONLY_PART_TYPES] as const;
export type InvokePartType = (typeof INVOKE_PART_TYPES)[number];
/** An inline AgSource: the only source whose bytes a worker has. */
export type InlineSource = Extract<AgSource, { type: "base64" }>;
/** One of {@link Invoke.parts}: a silverprotocol AgBlock of any kind but `text` and `image`, its source as sent. */
export type InvokePart = Exclude<AgBlock, { type: "text" | "image" }>;
/** A media part ({@link MEDIA_PART_TYPES}). */
export type MediaPart = Extract<InvokePart, { type: MediaPartType }>;
/** A media part whose bytes are inline: the only kind of part a model API may take natively. */
export type InlineMediaPart = MediaPart & { source: InlineSource };
/** The most parts one invoke carries: the Router's one cross-kind count (images on `attachments` count there too). */
export const TURN_PARTS_MAX = 16;
/**
 * The largest part, in decoded bytes, checked here again: at least the Router's own per-part cap, so the worker never
 * refuses a part the Router admitted.
 */
export const TURN_PART_MAX_BYTES = 4_500_000;
/**
 * Capability (worker → Router, in the hello of an invoke that carried parts): this worker delivers every part, natively
 * or as a file and note. Beside it, one {@link partCapability} per kind it took natively.
 */
export const PARTS_CAPABILITY = "invoke.parts.v1";
/**
 * How one part reached the model (design v7 D1, the platform lead's third ack state): `native` as the model API's own
 * block; `file` stored and named in the files note, of a type the model can open with its file tool this turn;
 * `file-unreadable` stored and named, the note telling the model it cannot open that type, so it tells the person.
 */
export const PART_STATES = ["native", "file", "file-unreadable"] as const;
export type PartState = (typeof PART_STATES)[number];
/** A {@link PartState} as a hello is READ: a state a later worker names that this release does not know is `unknown`. */
export type HelloPartState = PartState | "unknown";
/** The capability naming a media kind taken natively: `invoke.audio.v1`, `invoke.file.v1`, `invoke.document.v1`. */
export function partCapability(kind: MediaPartType): string {
  return `invoke.${kind}.v1`;
}
/**
 * One block of {@link Invoke.turnContext}: `@silverprotocol/core`'s `AgBlock`, of the kinds in
 * {@link TURN_CONTEXT_BLOCK_TYPES}. Imported as a TYPE only (`imports-type-only.test.ts`), so nothing of that package
 * loads at runtime.
 */
export type TurnContextBlock = Extract<AgBlock, { type: (typeof TURN_CONTEXT_BLOCK_TYPES)[number] }>;
/** The closed set of `AgBlock` kinds {@link Invoke.turnContext} carries in v1. Every other kind is refused. */
export const TURN_CONTEXT_BLOCK_TYPES = ["text"] as const;
/** The most UTF-8 bytes of text {@link Invoke.turnContext} carries in one invoke, over all its blocks. */
export const TURN_CONTEXT_MAX_BYTES = 16 * 1024;
/** The most UTF-8 bytes of {@link InvokeSessionContext.text} in one invoke. */
export const SESSION_CONTEXT_MAX_BYTES = 64 * 1024;
/** How a {@link InvokeSessionContext} reaches this turn. */
export const SESSION_CONTEXT_DELIVERIES = ["full", "changed", "cleared"] as const;
export type SessionContextDelivery = (typeof SESSION_CONTEXT_DELIVERIES)[number];
/**
 * {@link Invoke.sessionContext}: the text (empty on `cleared`), the sha256 of that text as 64 lowercase hex (the
 * Router's compare key), and how it is delivered.
 */
export interface InvokeSessionContext {
  text: string;
  sha: string;
  delivery: SessionContextDelivery;
}
/**
 * Capability (worker → Router, in the hello of the invoke it applies to): this worker hands
 * {@link Invoke.turnContext} to its model with the turn. Without it the Router counts the context as ignored.
 */
export const TURN_CONTEXT_CAPABILITY = "turn-context.v1";
/**
 * Capability (worker → Router, in the hello of the invoke it applies to): this worker hands
 * {@link Invoke.sessionContext} to its model on a delivery turn.
 */
export const SESSION_CONTEXT_CAPABILITY = "session-context.v1";
/** The image types an {@link InvokeImageAttachment} may carry. */
export const INVOKE_IMAGE_MIME_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;
/** One of {@link INVOKE_IMAGE_MIME_TYPES}. */
export type InvokeImageMimeType = (typeof INVOKE_IMAGE_MIME_TYPES)[number];
/**
 * One attached image: its bytes in standard base64 (RFC 4648: no `data:`
 * prefix, no line breaks) and its type.
 */
export interface InvokeImageAttachment {
  kind: "inline";
  mimeType: InvokeImageMimeType;
  data: string;
}
/**
 * Capability (worker → Router, in the hello of the invoke it applies to): this
 * worker hands the invoke's {@link Invoke.attachments} to its model with the
 * turn's input. Announced only on an invoke that carried attachments, before
 * the invoke's first native.
 */
export const INVOKE_IMAGES_CAPABILITY = "invoke.images.v1";
/**
 * Router → worker: "I can end this conversation for you on this turn." It has
 * no fields today; its presence is the offer.
 */
export type InvokeThreadCloseOffer = Record<string, never>;
/**
 * Capability (worker → Router, in the hello of the invoke it applies to): this
 * worker honours {@link Invoke.suspend} and {@link Invoke.resume}. Announced
 * only on an invoke that carried `suspend`, before the invoke's first native.
 */
export const HOST_SUSPEND_CAPABILITY = "host.suspend.v1";
/**
 * The largest envelope any worker may emit, measured in UTF-8 bytes on the
 * envelope's JSON-string form (`JSON.stringify(envelope)`, quotes and escapes
 * included). A Router's offer may only lower it.
 */
export const SUSPEND_ENVELOPE_MAX_BYTES = 2 * 1024 * 1024;
/** Router → worker: "I can store a pause for this turn, up to this many bytes of envelope." */
export interface InvokeSuspendOffer {
  /** A positive integer; the effective cap is the smaller of this and {@link SUSPEND_ENVELOPE_MAX_BYTES}. */
  maxEnvelopeBytes: number;
}
/** How a person decided one pending ask. */
export type ResumeAnswerStatus = "resolved" | "declined";
/**
 * One decision on a pending ask. The worker maps it to its SDK's approve
 * (`resolved`) or reject (`declined`). `askId` is the ask's AgJSON id;
 * `toolCallId` is the call the framework paused on, as the Router stored it.
 */
export interface ResumeAnswer {
  askId: string;
  toolCallId: string;
  status: ResumeAnswerStatus;
}
/** Router → worker: continue the paused run whose state is `envelope`, with these decisions. */
export interface InvokeResume {
  /** The opaque run state, exactly as the worker sent it in its {@link SuspendEvent}. */
  envelope: string;
  /** One decision per pending ask; never empty. */
  answers: ResumeAnswer[];
  /** The sequence number of the user message the paused turn answered, when the Router knows it. */
  pausedUserSeq?: number;
}
/** One tool withheld from a turn's catalog: `server` is the MCP server's key, `tool` the tool's name on that server. */
export interface WithheldTool {
  server: string;
  tool: string;
}
/** What the Router's welcome card shows: its heading, its message, and the labels of its options. */
export interface FirstImpressionShown {
  heading: string;
  message: string;
  options: string[];
}
/** Graceful termination (also signalled by stdin EOF). */
export interface Shutdown {
  type: "shutdown";
}
/**
 * A well-formed control line whose `type` this release does not know
 * (guuey#3434). A newer Router may send it, so it is returned, never thrown:
 * the worker skips it and reads on. Never interpreted; only `rawType` (the type
 * string exactly as received, untruncated) is kept, so a reader can log it.
 */
export interface UnknownControl {
  readonly type: "unknown";
  readonly rawType: string;
}
export type ControlMessage = Invoke | Shutdown | UnknownControl;

// ── Worker → Router: the event stream (fd 3) ────────────────────────────────

/** Stream a chunk of assistant output. */
export interface TextEvent {
  type: "text";
  text: string;
}
/** Terminal success. `result` is the turn's final text. */
export interface DoneEvent {
  type: "done";
  stopReason: StopReason;
  result: string;
  /**
   * The worker asks the Router to end this conversation after this turn, for
   * the reason `code` names, and to tell the person `message`. Sent only on an
   * invoke that carried {@link Invoke.threadClose}. The Router checks it again
   * (`endThreadProblem`) and ignores one that breaks the rules. An older
   * Router ignores the field, and the turn ends as an ordinary turn.
   */
  endThread?: EndThread;
}
/**
 * A worker's request to end the conversation. `code` is the worker's own
 * machine-readable reason, 1–40 characters: an upper-case letter, then
 * upper-case letters, digits or `_` (e.g. `CHAT_FULL`); the Router hands it to
 * the client prefixed `app:`, apart from the platform's own codes. `message`
 * is what the person reads, verbatim: 1–500 characters, no control characters
 * other than `\n`.
 */
export interface EndThread {
  code: string;
  message: string;
}
/** Terminal failure. */
export interface ErrorEvent {
  type: "error";
  message: string;
}
/**
 * Pass-through carrier for framework-native SDK events (fd-3).
 * The Worker emits these opaquely; the Router dispatches to the matching
 * `@silverprotocol/<framework>` normalizer.
 *
 * `framework` is typed as `string` rather than the `AgentFramework` enum from
 * `@guuey/config` to keep this package dependency-free. The Router validates
 * `framework` against the real enum before dispatching.
 */
export interface NativeEvent {
  readonly type: "native";
  /** The framework whose native event this is — Router picks the normalizer. */
  readonly framework: string;
  /** One native SDK event, opaque JSON; only the Router's normalizer reads it. */
  readonly event: JsonValue;
}
/**
 * Additive-optional in protocol v1 (the SDK-version handshake, model-release
 * playbook §8 item B). A worker MAY emit this once, before any native/turn
 * event, to report its own SDK provenance. The Router treats it as Router-plane
 * ONLY: never forwarded to the SSE client, never fed to a `@silverprotocol/*`
 * normalizer (it is not an AgJSON-eligible event) — just logged + carried into
 * the invoke's completion telemetry. Absence is fully tolerated (older workers
 * that predate this event, or a builder's own `serve()`-based worker that never
 * emits it): the Router simply has no SDK provenance to log for that invoke.
 */
export interface WorkerHelloEvent {
  readonly type: "hello";
  /** The framework this worker runs — matches `NativeEvent.framework`. */
  readonly framework: string;
  /** The SDK package name, e.g. `"@anthropic-ai/claude-agent-sdk"`; `null` when unknown/inapplicable. */
  readonly sdkName: string | null;
  /** The SDK's installed version, resolved at RUNTIME (never a hardcoded literal); `null` when unresolvable. */
  readonly sdkVersion: string | null;
  /**
   * Additive-optional: behaviours beyond protocol v1 this worker performs, as capability names a Router
   * may opt into. Unknown names are ignored, and absence means none. A Router honours a capability only
   * from a hello that PRECEDES the invoke's first native event; a later hello changes nothing.
   */
  readonly capabilities?: readonly string[];
  /**
   * Thread resume (guuey#3407 B3): what the host passed this turn and, on a `resume`, what it measured in the
   * stored session before the CLI started. Sent ONLY in the FIRST hello of an invoke that carried
   * {@link Invoke.cliSession} and that the host applied, beside {@link CLI_SESSION_CAPABILITY}. A Router
   * accepts it only from that first frame; an older Router ignores it.
   */
  readonly cliSession?: HelloCliSession;
  /**
   * SDK thread resume (guuey#3517): {@link HelloCliSession}'s twin for a host that keeps an SDK's own session store
   * (OpenAI Agents, Google ADK) instead of a Claude CLI session file. Sent beside {@link SDK_SESSION_CAPABILITY}, only
   * in the FIRST hello of an invoke that carried {@link Invoke.cliSession} and that the host applied. Every value is
   * the slot's own word: diagnostics and a cooperative check, never authority. An older Router ignores it.
   */
  readonly session?: HelloSdkSession;
  /**
   * Design v7 D1: each part's {@link PartState}, positional with {@link Invoke.parts}, sent only on an invoke that
   * carried parts, beside {@link PARTS_CAPABILITY}. The truth per part: `invoke.parts.v1` never claims a part the model
   * cannot open. An older Router ignores it; a state this release does not know reads as `unknown`.
   */
  readonly parts?: readonly HelloPartState[];
}

/**
 * Capability: this host runs the invoke's {@link Invoke.cliSession} (a `start` under the Router's session id, or a
 * `resume` of it) and reports {@link WorkerHelloEvent.cliSession}. Announced only on an invoke that carried the
 * field and that the host applied. A Router stamps a thread for resume only after a hello that announced it.
 */
export const CLI_SESSION_CAPABILITY = "cli-session.v1";

/**
 * The form of `@guuey/worker`'s one content hash (`cli-session-hash.ts`, shared with `@guuey/host`): which fields
 * of which blocks, in which order, length-prefixed how. Bumped whenever that form changes, so a Router comparing
 * values of two forms resets the thread benignly instead of reading the change as a tamper.
 */
// 2 (guuey#4386): an MCP server hashes as its name and transport type; form 1 also hashed its URL.
export const CLI_SESSION_HASH_VERSION = 2;

/**
 * Capability: this host runs the invoke's {@link Invoke.cliSession} against an SDK's own session store (a `start`
 * under the Router's session id, or a `resume` of it) and reports {@link WorkerHelloEvent.session}. Announced only on
 * an invoke that carried the field and that the host applied. A host without it ignores `cliSession` entirely, so a
 * Router sends a `resume` for an SDK kind only to an image whose trusted build record names it.
 */
export const SDK_SESSION_CAPABILITY = "sdk-session.v1";

/**
 * The form of the SDK host's content hashes in {@link HelloSdkSession} (every sha but `stored.fileSha256`), bumped
 * whenever that form changes, so a Router comparing values of two forms resets the thread benignly instead of
 * reading the change as a tamper. Independent of {@link CLI_SESSION_HASH_VERSION}.
 */
export const SDK_SESSION_HASH_VERSION = 1;

/**
 * The most entries {@link HelloSdkStored.promptShas} and {@link HelloSdkStored.lastPromptShas} may each hold (about
 * 34 KB of hello). A thread past it is not resumable: the host rotates it to a fresh `start` with history.
 */
export const SDK_SESSION_PROMPT_SHAS_MAX = 256;

/** The most entries {@link HelloSdkStored.sessionIds} may hold. */
export const SDK_SESSION_IDS_MAX = 16;

/**
 * The `error` event's message prefix when a `resume` could not be confirmed or applied: the CLI did not open the
 * session the Router named (its first message was not the `init` of that id), the stored session did not match the
 * platform's record, or the worker could not apply it. Nothing of the turn was forwarded, and the host never falls back
 * on its own. A resume whose FIRST hello lacks {@link CLI_SESSION_CAPABILITY} is reset by the Router at that hello and
 * re-run as a `start`, whatever the error says; after a hello that announced it, a Router that maps this prefix to a
 * `resume-failed` reset does the same, and one that does not ends the turn as failed.
 */
export const CLI_SESSION_RESUME_FAILED = "cli_session_resume_failed";

/**
 * Run this turn's Claude CLI session under the Router's id: `start` creates it (the turn carries its history as
 * today), `resume` continues it (the turn carries no history; the session file is the transcript). Absent: the
 * host runs exactly as before, under a random id. The id is the Router's, never derived by the host, and must be
 * a UUID. An older host ignores the field and never announces {@link CLI_SESSION_CAPABILITY}.
 */
export interface InvokeCliSession {
  readonly mode: "start" | "resume";
  readonly id: string;
  /**
   * On a `resume`, the platform's record of the thread's last turn: that turn's hello `lastPromptSha` (64 lowercase
   * hex). The host compares the stored session with it ({@link compareStoredSession}) BEFORE it starts the CLI and
   * refuses on a mismatch: the cooperative half (guuey#3407 6a, F1). The platform's own comparison on the hello stays
   * the one that gates the turn. Absent from an older Router: no host check, as before.
   */
  readonly expectLastPromptSha?: string;
}

/** The hello's thread-resume block ({@link WorkerHelloEvent.cliSession}). Every sha is `@guuey/host`'s content hash. */
export interface HelloCliSession {
  /** {@link CLI_SESSION_HASH_VERSION} of the host that computed every value below. */
  readonly hashVersion: number;
  /** The class-level system prompt passed to the SDK this turn. */
  readonly systemPromptSha256: string;
  /** The agent configuration passed to the SDK this turn, one sha per field. */
  readonly headerShas: HelloHeaderShas;
  /** This turn's user message, every block exactly as passed to the CLI. */
  readonly promptSha: string;
  /** The UTF-8 byte length of that message's text blocks. */
  readonly promptBytes: number;
  /** This turn's own text block, the last block of the message. */
  readonly lastPromptSha: string;
  /** On a `resume` only: the stored session, measured without following links before the CLI started. */
  readonly stored?: HelloStoredMeasures;
}

/** One sha per agent-configuration field passed to the SDK. */
export interface HelloHeaderShas {
  readonly model: string;
  readonly permissionMode: string;
  readonly tools: string;
  readonly mcpConfig: string;
}

/** What a `resume` found in the stored session (see {@link HelloCliSession.stored}). */
export interface HelloStoredMeasures {
  /** Set when the session file could not be read as a regular file; every other measure is then empty. */
  readonly readError?: "missing" | "not-regular" | "link";
  /** Every stored system prompt, in file order. */
  readonly systemPromptShas: readonly string[];
  /** One walk per leaf of the session's entry graph. */
  readonly walks: readonly HelloWalk[];
  /** Every stored last-prompt text, in file order. */
  readonly lastPromptShas: readonly string[];
  /**
   * Every distinct session id written in the file's own records, in file order (guuey#3407 6a, cto D1): the file's
   * identity, which is not its prompts (two threads whose last prompts are equal hash equal). Absent from a host that
   * predates it; a comparison then cannot vouch for the file's identity ({@link compareStoredSession} refuses).
   */
  readonly sessionIds?: readonly string[];
  /** The session directory's tree, relative paths, links suffixed `@link`. */
  readonly entries: readonly string[];
  /** Lines and entries the host could not classify as the pinned CLI writes them (an edit it cannot vouch for). */
  readonly unclassified: number;
  /** Damage rather than an edit: unparseable lines, a parent that names no entry, a loop, an entry no walk reaches. */
  readonly corrupt: number;
  /** Repeated entries equal to their first occurrence except for an added `slug`. */
  readonly benignDuplicates: number;
  /** Distinct prompt entries in the whole file. */
  readonly filePromptEntries: number;
  /** Distinct compaction-summary entries in the whole file. */
  readonly fileCompactSummaries: number;
}

/** One root-to-leaf path of the stored session. */
export interface HelloWalk {
  /** Whether this is the leaf the file's last last-prompt names. */
  readonly fromLastPromptLeaf: boolean;
  /** The prompt entries on the path, root to leaf. */
  readonly promptShas: readonly string[];
  /** The compaction-summary entries on the path. */
  readonly compactSummaries: number;
  /** Whether the path's root is a compaction boundary pointing at the other walk's leaf, elsewhere, or not at all. */
  readonly boundary: "none" | "links-other-leaf" | "dangling";
}

/** The SDK whose own session store a {@link HelloSdkSession} measures. */
export type SdkSessionKind = "openai-agents" | "google-adk";

/**
 * The hello's SDK thread-resume block ({@link WorkerHelloEvent.session}): the twin of {@link HelloCliSession} for an
 * SDK's own session store, with the same field meanings where the names match. Every sha is 64 lowercase hex.
 * A Router keeps it only when EVERY field is well formed and within bounds ({@link SDK_SESSION_PROMPT_SHAS_MAX},
 * {@link SDK_SESSION_IDS_MAX}) and `stored` is consistent (equal-length prompt lists, distinct session ids, and on a
 * `readError` nothing listed or counted); anything else drops the whole block, never part of it.
 */
export interface HelloSdkSession {
  /** The SDK the host ran this turn. */
  readonly kind: SdkSessionKind;
  /** {@link SDK_SESSION_HASH_VERSION} of the host that computed every value below; an integer of at least 1. */
  readonly hashVersion: number;
  /** The class-level system prompt passed to the SDK this turn. */
  readonly systemPromptSha256: string;
  /** The agent configuration passed to the SDK this turn, one sha per field. */
  readonly headerShas: HelloSdkHeaderShas;
  /** This turn's user item, every block exactly as passed to the SDK. */
  readonly promptSha: string;
  /** The UTF-8 byte length of that item's text blocks. */
  readonly promptBytes: number;
  /** This turn's own text block, the last block of the item. */
  readonly lastPromptSha: string;
  /** On a `resume` only: the stored session, measured without following links before the run. */
  readonly stored?: HelloSdkStored;
}

/** One sha per agent-configuration field passed to the SDK (no permission mode: the SDKs have none). */
export interface HelloSdkHeaderShas {
  readonly model: string;
  readonly tools: string;
  readonly mcpConfig: string;
}

/** What a `resume` found in the SDK's stored session (see {@link HelloSdkSession.stored}). */
export interface HelloSdkStored {
  /**
   * Set when the store could not be read as one regular file: absent, not a regular file, a link, or a side file
   * (`-wal`, `-shm`, a journal) beside it. Neither a link nor a side file is opened; every list is then empty, every
   * count 0 and `fileSha256` the sha256 of no bytes, and a Router drops the whole block when any of them is not.
   */
  readonly readError?: "missing" | "not-regular" | "link" | "side-file";
  /**
   * PLAIN sha256 of the store's bytes as found, lowercase hex: the supervisor's form, not the length-prefixed
   * content hash (on a `readError`, the sha256 of no bytes, enforced).
   */
  readonly fileSha256: string;
  /** The stored items, a diagnostic only. */
  readonly itemCount: number;
  /**
   * Entry i is turn i's hello `promptSha` (the whole stored user item); at most {@link SDK_SESSION_PROMPT_SHAS_MAX},
   * and exactly as many entries as {@link lastPromptShas} (unequal lengths drop the whole block).
   */
  readonly promptShas: readonly string[];
  /**
   * Entry i is turn i's hello `lastPromptSha` (that item's own text block); at most {@link SDK_SESSION_PROMPT_SHAS_MAX},
   * and exactly as many entries as {@link promptShas}.
   */
  readonly lastPromptShas: readonly string[];
  /**
   * Every distinct session id in the store, in store order, each a UUID; at most {@link SDK_SESSION_IDS_MAX}. Distinct
   * is enforced byte for byte: a repeated id drops the whole block (ids differing only in case are not repeats).
   */
  readonly sessionIds: readonly string[];
  /** Rows that fail to parse as the SDK writes them. */
  readonly corrupt: number;
  /** Rows of a type the host's SDK never writes. */
  readonly unclassified: number;
  /** SDK compaction rows: the host pins compaction off, so any is a stored mismatch. */
  readonly compactions: number;
}

/**
 * Capability: this worker feeds the google-adk normalizer the native `{ type: "__host_complete__" }`
 * after the ADK run returned NORMALLY, never after a throw, an abort or a cancel, and before `done`
 * (AgJSON §8.0 host obligation 4). A Router opts the facet into `hostCompletion` only on this word,
 * because an opted-in facet holds every successful turn open until the sentinel arrives.
 */
export const ADK_HOST_COMPLETION_CAPABILITY = "adk.host-completion";

/**
 * Capability: this worker applies the agent's tool gates itself: `tools.allowlist` and
 * `tools.denylist` as the turn's mode narrows them, and the invoke's `withheldTools`, through
 * `@guuey/config`'s shared gate (deny wins; an unreadable denylist entry keeps no MCP tool).
 * Announced in every invoke's hello by a worker that lists it in `serveNative`'s
 * `capabilities` (guuey#2549's declared list; the scaffolds do). A Router only reads it: a builder worker whose hello lacks
 * it, on a turn whose agent declares gates, may ignore them, and the Router says so. It changes
 * nothing about the turn.
 */
export const TOOL_GATES_CAPABILITY = "tool-gates.v1";

/**
 * The worker paused on pending asks: `envelope` is its serialized run state and
 * `askIds` the AgJSON ids of the asks it waits on. Router-plane only, like
 * `hello`: never relayed to a client, never fed to a normalizer, never
 * persisted. Rules:
 *
 * - Sent ONLY on an invoke that carried {@link Invoke.suspend}, from a worker
 *   that announced {@link HOST_SUSPEND_CAPABILITY} in that invoke's hello. An
 *   older Router fails the turn on this event, so the offer is the gate
 *   ({@link createSuspendWriter} returns no writer without it).
 * - Sent after the invoke's natives and BEFORE its terminal event. `done` keeps
 *   `stopReason: "end_turn"`.
 * - `askIds` are the ids the framework's AgJSON facet minted for the pending
 *   approvals; the Router accepts the pause only when they equal the paused
 *   turn's asks exactly.
 * - The envelope's JSON-string form is at most the offer's
 *   `maxEnvelopeBytes` and {@link SUSPEND_ENVELOPE_MAX_BYTES}.
 */
export interface SuspendEvent {
  readonly type: "suspend";
  readonly envelope: string;
  readonly askIds: readonly string[];
}
export type WorkerEvent = TextEvent | DoneEvent | ErrorEvent | NativeEvent | WorkerHelloEvent | SuspendEvent;
/**
 * A well-formed event line whose `type` this release does not know
 * (guuey#3434): a newer worker may emit it. Returned by `readEvent`, never
 * interpreted; only `rawType` (exactly as received, untruncated) is kept. It is
 * NOT a {@link WorkerEvent}: a reader must decide, by its own bounds, to skip it.
 *
 * Before adding a NEW event type (cto, guuey#3435 N1): an older Router skips an
 * unknown type only within a bounded budget per turn (its queued-events and
 * queued-bytes limits), so the skip is a fallback, not a channel. A new type
 * that can repeat within a turn is emitted only to a Router that announced it
 * knows that type (a capability gate); never rely on the skip for it.
 */
export interface UnknownEvent {
  readonly type: "unknown";
  readonly rawType: string;
}
/** What `readEvent` returns: a known event, or an {@link UnknownEvent}. */
export type ParsedEvent = WorkerEvent | UnknownEvent;
