/**
 * Tier-1 typed interpreter: validate one NDJSON control line (Router→Worker, fd
 * 0) into a typed {@link ControlMessage}. Hand-rolled guards keep the package
 * dependency-free. A malformed line throws a clear error (never a silent skip);
 * a well-formed line of a type this release does not know is returned as an
 * {@link UnknownControl} (guuey#3434), so a newer Router never kills it.
 */
import type {
  AuthMode,
  ControlMessage,
  DoneEvent,
  ErrorEvent,
  Fs,
  HistoryMessage,
  Identity,
  Invoke,
  JsonValue,
  NativeEvent,
  PriorMemoryRecord,
  ProfileSection,
  FirstImpressionPush,
  Shutdown,
  StopReason,
  ParsedEvent,
  UnknownControl,
  UnknownEvent,
  TextEvent,
  WorkerHelloEvent,
  McpAvailability,
  McpAvailabilityState,
  WithheldTool,
  FirstImpressionShown,
  InvokeResume,
  InvokeSuspendOffer,
  ResumeAnswer,
  SuspendEvent,
  EndThread,
  InvokeImageAttachment,
  InvokeCliSession,
  HelloCliSession,
  HelloHeaderShas,
  HelloStoredMeasures,
  HelloWalk,
  HelloSdkSession,
  HelloSdkHeaderShas,
  HelloSdkStored,
  SdkSessionKind,
} from "./protocol.js";
import { checkSessionContext, checkTurnContext } from "./turn-context.js";
import { parseInvokeParts } from "./turn-parts.js";
import { parseClientCatalogs } from "./client-catalogs.js";
import { endThreadProblem } from "./end-thread.js";
import { isInputKind, PART_STATES, SDK_SESSION_IDS_MAX, SDK_SESSION_PROMPT_SHAS_MAX, type HelloPartState, type PartState } from "./protocol.js";
import { isInvokeImageMimeType, isStandardBase64 } from "./images.js";

export function isInvoke(m: ControlMessage): m is Invoke {
  return m.type === "invoke";
}
export function isShutdown(m: ControlMessage): m is Shutdown {
  return m.type === "shutdown";
}
export function isUnknownControl(m: ControlMessage): m is UnknownControl {
  return m.type === "unknown";
}

function isObject(v: unknown): v is Record<string, JsonValue> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseIdentity(v: JsonValue | undefined): Identity {
  if (!isObject(v) || typeof v.userId !== "string") {
    throw new Error("invoke.identity missing string `userId`");
  }
  const authMode: AuthMode = v.authMode === "authenticated" ? "authenticated" : "anonymous";
  return { userId: v.userId, authMode };
}

function parseFs(v: JsonValue | undefined): Fs {
  if (
    !isObject(v) ||
    typeof v.app !== "string" ||
    typeof v.home !== "string" ||
    typeof v.session !== "string"
  ) {
    throw new Error("invoke.fs missing string `app`/`home`/`session`");
  }
  return { app: v.app, home: v.home, session: v.session };
}

function parseHistory(v: JsonValue | undefined): HistoryMessage[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error("invoke.history must be an array");
  return v.map((m) => {
    if (!isObject(m) || typeof m.text !== "string") {
      throw new Error("invoke.history entry missing string `text`");
    }
    return {
      role: m.role === "agent" ? "agent" : "user",
      text: m.text,
      // guuey#2549: an unknown kind reads as none (additive, never fatal).
      ...(isInputKind(m.inputKind) ? { inputKind: m.inputKind } : {}),
    };
  });
}

/**
 * Parse the optional `priorMemory` push (§1.4). Lenient by design — a malformed
 * entry (no `value`, or a non-object) is DROPPED rather than throwing, so a
 * stray memory record never fails an otherwise-valid turn. Returns `undefined`
 * when absent or when no entry survives (so the field stays off the Invoke).
 */
function parsePriorMemory(v: JsonValue | undefined): PriorMemoryRecord[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: PriorMemoryRecord[] = [];
  for (const entry of v) {
    if (isObject(entry) && "value" in entry) {
      out.push({
        value: entry.value,
        ...(typeof entry.key === "string" ? { key: entry.key } : {}),
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Parse the optional `profileSections` push (cross-app-profile T7). Lenient like
 * {@link parsePriorMemory}: a non-conforming entry (not an object, or missing a
 * string `app`/`content`) is DROPPED, never throwing. Returns `undefined` when
 * absent or when no entry survives (so the field stays off the Invoke).
 */
/** Parse the optional `firstImpression` push (guuey#1183): the identity fields
 *  (+ `variance` when a non-empty object, guuey#1256) or nothing. */
function parseFirstImpression(v: JsonValue | undefined): FirstImpressionPush | undefined {
  if (!isObject(v)) return undefined;
  if (typeof v.chipKey !== "string" || v.chipKey === "") return undefined;
  if (typeof v.intent !== "string" || v.intent === "") return undefined;
  if (!isObject(v.contract)) return undefined;
  // guuey#1256: carry a non-empty `variance` through so the host can emit
  // `blueprintDraft.variance` and ggui's exact `(contract, variance)` key
  // reaches the variance-named binding. An empty/absent variance collapses to
  // ggui's default variant → dropped so the field stays off the args.
  // Forwarded verbatim (ggui validates the strict shape at its wire), parallel
  // to `contract`; an unknown top-level key is ignored (N-1 tolerance, #1213).
  const variance = isObject(v.variance) && Object.keys(v.variance).length > 0 ? v.variance : undefined;
  return {
    chipKey: v.chipKey,
    intent: v.intent,
    contract: v.contract,
    ...(typeof v.blueprintId === "string" && v.blueprintId !== "" ? { blueprintId: v.blueprintId } : {}),
    ...(variance !== undefined ? { variance } : {}),
  };
}

function parseProfileSections(v: JsonValue | undefined): ProfileSection[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: ProfileSection[] = [];
  for (const entry of v) {
    if (isObject(entry) && typeof entry.app === "string" && typeof entry.content === "string") {
      out.push({ app: entry.app, content: entry.content });
    }
  }
  return out.length > 0 ? out : undefined;
}

const MCP_AVAILABILITY_STATES: ReadonlySet<string> = new Set([
  "connected",
  "needs_authorization",
  "denied",
  "unavailable",
]);

function isMcpAvailabilityState(v: unknown): v is McpAvailabilityState {
  return typeof v === "string" && MCP_AVAILABILITY_STATES.has(v);
}

/**
 * guuey#901 — `mcpAvailability`: an array of `{ server, state }`; a malformed
 * entry (no string server, out-of-enum state) is DROPPED, not coerced, and an
 * absent / non-array / empty field is `undefined` so it never lands on the
 * typed Invoke as an empty list the renderers would have to re-gate.
 */
function parseMcpAvailability(v: JsonValue | undefined): McpAvailability[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: McpAvailability[] = [];
  for (const entry of v) {
    if (!isObject(entry)) continue;
    if (typeof entry.server !== "string" || entry.server.length === 0) continue;
    if (!isMcpAvailabilityState(entry.state)) continue;
    out.push({ server: entry.server, state: entry.state });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * The Router's pause offer: kept only when `maxEnvelopeBytes` is a positive
 * integer, reduced to that one field. Anything else is dropped (never thrown),
 * so a malformed offer reads as "no offer" and the worker never pauses.
 */
function parseSuspendOffer(v: JsonValue | undefined): InvokeSuspendOffer | undefined {
  if (!isObject(v)) return undefined;
  const max = v.maxEnvelopeBytes;
  if (typeof max !== "number" || !Number.isInteger(max) || max <= 0) return undefined;
  return { maxEnvelopeBytes: max };
}

function parseResumeAnswer(v: JsonValue): ResumeAnswer | undefined {
  if (!isObject(v)) return undefined;
  const { askId, toolCallId, status } = v;
  if (typeof askId !== "string" || askId.length === 0) return undefined;
  if (typeof toolCallId !== "string" || toolCallId.length === 0) return undefined;
  if (status !== "resolved" && status !== "declined") return undefined;
  return { askId, toolCallId, status };
}

/**
 * The Router's resume: kept only when EVERY part is well formed (a non-empty
 * string `envelope`, a non-empty `answers` list whose every entry has a
 * non-empty `askId` and `toolCallId` and a known `status`, and, when present, a
 * non-negative integer `pausedUserSeq`). Anything else drops the whole value,
 * never part of it: a resume missing one decision must not continue the run.
 * Never throws, so a malformed resume reads as an ordinary turn.
 */
function parseResume(v: JsonValue | undefined): InvokeResume | undefined {
  if (!isObject(v)) return undefined;
  const { envelope, answers, pausedUserSeq } = v;
  if (typeof envelope !== "string" || envelope.length === 0) return undefined;
  if (!Array.isArray(answers) || answers.length === 0) return undefined;
  const parsed: ResumeAnswer[] = [];
  for (const entry of answers) {
    const answer = parseResumeAnswer(entry);
    if (answer === undefined) return undefined;
    parsed.push(answer);
  }
  if (pausedUserSeq !== undefined) {
    if (typeof pausedUserSeq !== "number" || !Number.isInteger(pausedUserSeq) || pausedUserSeq < 0) {
      return undefined;
    }
    return { envelope, answers: parsed, pausedUserSeq };
  }
  return { envelope, answers: parsed };
}

/**
 * The turn's images: kept only when EVERY entry is an inline image of an
 * allowlisted type whose data is non-empty standard base64. Anything else drops
 * the whole list, never part of it: a worker must not announce that it reads
 * the turn's images and then show its model fewer than the person sent. Never
 * throws, so a malformed list reads as a turn without images.
 */
function parseAttachments(v: JsonValue | undefined): InvokeImageAttachment[] | undefined {
  if (!Array.isArray(v) || v.length === 0) return undefined;
  const out: InvokeImageAttachment[] = [];
  for (const entry of v) {
    if (!isObject(entry) || entry.kind !== "inline") return undefined;
    const { mimeType, data } = entry;
    if (!isInvokeImageMimeType(mimeType)) return undefined;
    if (typeof data !== "string" || !isStandardBase64(data)) return undefined;
    out.push({ kind: "inline", mimeType, data });
  }
  return out;
}

/**
 * Thread resume (guuey#3407 B3): a well-formed `{mode, id}` with a known mode and a non-empty id, or nothing. The host
 * checks the id is a UUID before it spawns anything; the parser keeps any non-empty string so that check can name it.
 * Never throws: a malformed field reads as absent, which is today's turn exactly.
 */
/** A sha the host computes: 64 lowercase hex. */
const SHA256_HEX = /^[0-9a-f]{64}$/;

function parseInvokeCliSession(v: JsonValue | undefined): InvokeCliSession | undefined {
  if (!isObject(v)) return undefined;
  const { mode, id, expectLastPromptSha } = v;
  if ((mode !== "start" && mode !== "resume") || typeof id !== "string" || id.length === 0) return undefined;
  if (expectLastPromptSha === undefined) return { mode, id };
  // Present but malformed drops the field whole: the turn runs without a resume, never with an unchecked one.
  if (typeof expectLastPromptSha !== "string" || !SHA256_HEX.test(expectLastPromptSha)) return undefined;
  return { mode, id, expectLastPromptSha };
}

const isString = (v: JsonValue): v is string => typeof v === "string";
const isCount = (v: JsonValue | undefined): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
function stringList(v: JsonValue | undefined): string[] | undefined {
  return Array.isArray(v) && v.every(isString) ? v : undefined;
}

function parseHeaderShas(v: JsonValue | undefined): HelloHeaderShas | undefined {
  if (!isObject(v)) return undefined;
  const { model, permissionMode, tools, mcpConfig } = v;
  if (typeof model !== "string" || typeof permissionMode !== "string" || typeof tools !== "string" || typeof mcpConfig !== "string") {
    return undefined;
  }
  return { model, permissionMode, tools, mcpConfig };
}

function parseWalk(v: JsonValue): HelloWalk | undefined {
  if (!isObject(v)) return undefined;
  const promptShas = stringList(v.promptShas);
  const { fromLastPromptLeaf, compactSummaries, boundary } = v;
  if (typeof fromLastPromptLeaf !== "boolean" || promptShas === undefined || !isCount(compactSummaries)) return undefined;
  if (boundary !== "none" && boundary !== "links-other-leaf" && boundary !== "dangling") return undefined;
  return { fromLastPromptLeaf, promptShas, compactSummaries, boundary };
}

function parseStoredMeasures(v: JsonValue | undefined): HelloStoredMeasures | undefined {
  if (!isObject(v)) return undefined;
  const { readError, unclassified, corrupt, benignDuplicates, filePromptEntries, fileCompactSummaries } = v;
  if (readError !== undefined && readError !== "missing" && readError !== "not-regular" && readError !== "link") return undefined;
  const systemPromptShas = stringList(v.systemPromptShas);
  const lastPromptShas = stringList(v.lastPromptShas);
  const entries = stringList(v.entries);
  if (systemPromptShas === undefined || lastPromptShas === undefined || entries === undefined || !Array.isArray(v.walks)) return undefined;
  // Optional (added after wire v1.2): absent from an older host; present but malformed drops the block whole.
  const sessionIds = v.sessionIds === undefined ? undefined : stringList(v.sessionIds);
  if (v.sessionIds !== undefined && sessionIds === undefined) return undefined;
  const walks: HelloWalk[] = [];
  for (const w of v.walks) {
    const walk = parseWalk(w);
    if (walk === undefined) return undefined;
    walks.push(walk);
  }
  if (!isCount(unclassified) || !isCount(corrupt) || !isCount(benignDuplicates) || !isCount(filePromptEntries) || !isCount(fileCompactSummaries)) {
    return undefined;
  }
  return {
    ...(readError !== undefined ? { readError } : {}),
    systemPromptShas,
    walks,
    lastPromptShas,
    ...(sessionIds !== undefined ? { sessionIds } : {}),
    entries,
    unclassified,
    corrupt,
    benignDuplicates,
    filePromptEntries,
    fileCompactSummaries,
  };
}

/**
 * The hello's thread-resume block: kept WHOLE when every field is well formed, otherwise dropped whole. A Router that
 * sees {@link CLI_SESSION_CAPABILITY} without the block reads a host fault and resets without a tamper event; a
 * half-parsed block could otherwise read as a measure the host never took. A `stored` that is present but malformed
 * drops the whole block for the same reason.
 */
function parseHelloCliSession(v: JsonValue | undefined): HelloCliSession | undefined {
  if (!isObject(v)) return undefined;
  const { hashVersion, systemPromptSha256, promptSha, promptBytes, lastPromptSha } = v;
  const headerShas = parseHeaderShas(v.headerShas);
  if (!isCount(hashVersion) || typeof systemPromptSha256 !== "string" || headerShas === undefined) return undefined;
  if (typeof promptSha !== "string" || !isCount(promptBytes) || typeof lastPromptSha !== "string") return undefined;
  let stored: HelloStoredMeasures | undefined;
  if (v.stored !== undefined) {
    stored = parseStoredMeasures(v.stored);
    if (stored === undefined) return undefined;
  }
  return { hashVersion, systemPromptSha256, headerShas, promptSha, promptBytes, lastPromptSha, ...(stored ? { stored } : {}) };
}

/**
 * A UUID, the grammar `@guuey/host` holds an invoke's `cliSession.id` to before it spawns anything: 8-4-4-4-12 hex,
 * either case.
 */
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const isSha = (v: JsonValue | undefined): v is string => typeof v === "string" && SHA256_HEX.test(v);
const isSdkSessionKind = (v: JsonValue | undefined): v is SdkSessionKind => v === "openai-agents" || v === "google-adk";
/** The plain sha256 of no bytes: a `stored.fileSha256` on a `readError`. */
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** A list of strings of at most `max` entries, each matching `entry`, or nothing. */
function boundedList(v: JsonValue | undefined, max: number, entry: RegExp): string[] | undefined {
  const list = stringList(v);
  return list !== undefined && list.length <= max && list.every((s) => entry.test(s)) ? list : undefined;
}

function parseSdkHeaderShas(v: JsonValue | undefined): HelloSdkHeaderShas | undefined {
  if (!isObject(v)) return undefined;
  const { model, tools, mcpConfig } = v;
  if (!isSha(model) || !isSha(tools) || !isSha(mcpConfig)) return undefined;
  return { model, tools, mcpConfig };
}

function parseSdkStored(v: JsonValue | undefined): HelloSdkStored | undefined {
  if (!isObject(v)) return undefined;
  const { readError, fileSha256, itemCount, corrupt, unclassified, compactions } = v;
  if (
    readError !== undefined &&
    readError !== "missing" &&
    readError !== "not-regular" &&
    readError !== "link" &&
    readError !== "side-file"
  ) {
    return undefined;
  }
  const promptShas = boundedList(v.promptShas, SDK_SESSION_PROMPT_SHAS_MAX, SHA256_HEX);
  const lastPromptShas = boundedList(v.lastPromptShas, SDK_SESSION_PROMPT_SHAS_MAX, SHA256_HEX);
  const sessionIds = boundedList(v.sessionIds, SDK_SESSION_IDS_MAX, UUID);
  if (!isSha(fileSha256) || promptShas === undefined || lastPromptShas === undefined || sessionIds === undefined) return undefined;
  if (!isCount(itemCount) || !isCount(corrupt) || !isCount(unclassified) || !isCount(compactions)) return undefined;
  // Entry i of each prompt list is turn i's, so the two lists are the same length.
  if (promptShas.length !== lastPromptShas.length) return undefined;
  // Every DISTINCT session id: a byte-equal repeat is not a measure the host takes.
  if (new Set(sessionIds).size !== sessionIds.length) return undefined;
  // A store that could not be read was never opened: nothing listed, nothing counted, the sha256 of no bytes.
  if (readError !== undefined) {
    if (promptShas.length !== 0 || lastPromptShas.length !== 0 || sessionIds.length !== 0) return undefined;
    if (itemCount !== 0 || corrupt !== 0 || unclassified !== 0 || compactions !== 0) return undefined;
    if (fileSha256 !== EMPTY_SHA256) return undefined;
  }
  return {
    ...(readError !== undefined ? { readError } : {}),
    fileSha256,
    itemCount,
    promptShas,
    lastPromptShas,
    sessionIds,
    corrupt,
    unclassified,
    compactions,
  };
}

/**
 * The hello's SDK thread-resume block (guuey#3517): kept WHOLE when every field is well formed and within bounds,
 * otherwise dropped whole, as {@link parseHelloCliSession} does. Bounds: every sha 64 lowercase hex; every count an
 * integer of at least 0 and `hashVersion` of at least 1; `promptShas` and `lastPromptShas` at most
 * {@link SDK_SESSION_PROMPT_SHAS_MAX} entries each, and of EQUAL length; `sessionIds` at most
 * {@link SDK_SESSION_IDS_MAX}, each a UUID, no two byte-equal; on a `readError`, every list empty, every count 0 and
 * `fileSha256` the sha256 of no bytes; `kind` a known SDK. A `stored` that is present but malformed drops the whole
 * block.
 */
function parseHelloSdkSession(v: JsonValue | undefined): HelloSdkSession | undefined {
  if (!isObject(v)) return undefined;
  const { kind, hashVersion, systemPromptSha256, promptSha, promptBytes, lastPromptSha } = v;
  const headerShas = parseSdkHeaderShas(v.headerShas);
  if (!isSdkSessionKind(kind) || !isCount(hashVersion) || hashVersion < 1) return undefined;
  if (!isSha(systemPromptSha256) || headerShas === undefined) return undefined;
  if (!isSha(promptSha) || !isCount(promptBytes) || !isSha(lastPromptSha)) return undefined;
  let stored: HelloSdkStored | undefined;
  if (v.stored !== undefined) {
    stored = parseSdkStored(v.stored);
    if (stored === undefined) return undefined;
  }
  return {
    kind,
    hashVersion,
    systemPromptSha256,
    headerShas,
    promptSha,
    promptBytes,
    lastPromptSha,
    ...(stored ? { stored } : {}),
  };
}

const isPartState = (state: string): state is PartState => (PART_STATES as readonly string[]).includes(state);
function parseHelloParts(v: JsonValue | undefined): HelloPartState[] | undefined {
  if (!Array.isArray(v) || !v.every(isString)) return undefined;
  return v.map((state) => (isPartState(state) ? state : "unknown"));
}

export function parseControl(line: string): ControlMessage {
  let raw: JsonValue;
  try {
    raw = JSON.parse(line) as JsonValue;
  } catch {
    throw new Error(`non-JSON control line: ${line.slice(0, 200)}`);
  }
  if (!isObject(raw)) {
    throw new Error(`control line is not an object: ${line.slice(0, 200)}`);
  }
  switch (raw.type) {
    case "invoke": {
      if (typeof raw.input !== "string") throw new Error("invoke missing string `input`");
      const priorMemory = parsePriorMemory(raw.priorMemory);
      const profileSections = parseProfileSections(raw.profileSections);
      const withheldTools = parseWithheldTools(raw.withheldTools);
      const clientCatalogs = parseClientCatalogs(raw.clientCatalogs);
      const firstImpressionShown = parseFirstImpressionShown(raw.firstImpressionShown);
      const firstImpression = parseFirstImpression(raw.firstImpression);
      const mcpAvailability = parseMcpAvailability(raw.mcpAvailability);
      const suspend = parseSuspendOffer(raw.suspend);
      const resume = parseResume(raw.resume);
      const attachments = parseAttachments(raw.attachments);
      const cliSession = parseInvokeCliSession(raw.cliSession);
      // The turn's and the session's context: each kept only when it passes the ONE check a Router sanitises with
      // (turn-context.ts), otherwise absent, never thrown. A Router refuses a failing value by its named rule before
      // it sends anything, so a failure here is a protocol fault, and reading it as absent keeps the turn the person typed.
      const turnContext = raw.turnContext === undefined ? undefined : checkTurnContext(raw.turnContext);
      const sessionContext = raw.sessionContext === undefined ? undefined : checkSessionContext(raw.sessionContext);
      const parts = parseInvokeParts(raw.parts);
      return {
        type: "invoke",
        input: raw.input,
        // guuey#2549: an unknown kind reads as none (a Router sends only a kind this worker declared).
        ...(isInputKind(raw.inputKind) ? { inputKind: raw.inputKind } : {}),
        identity: parseIdentity(raw.identity),
        fs: parseFs(raw.fs),
        // guuey#234: the "fs names REAL GuueyFS layers" signal — the host's
        // built-in tool gate. Omitted unless a real boolean so it never lands
        // as `undefined` (and a missing field reads as NOT bound, fail-closed).
        ...(typeof raw.fsBound === "boolean" ? { fsBound: raw.fsBound } : {}),
        history: parseHistory(raw.history),
        // §1.4 push-by-value context — additive, both optional. `priorState` uses
        // a `!== undefined` gate (not truthiness) so a falsy blob (null/0/"") is
        // preserved; `priorMemory` is omitted when empty/absent.
        ...(priorMemory ? { priorMemory } : {}),
        ...(raw.priorState !== undefined ? { priorState: raw.priorState } : {}),
        // memory-mcp prompted memory (spec §4) — DISTINCT from `priorMemory`
        // above (see the `Invoke.userMemory` doc). Omitted when absent/non-string
        // so it never lands on the typed Invoke as `undefined`.
        ...(typeof raw.userMemory === "string" ? { userMemory: raw.userMemory } : {}),
        // memory-mcp T5: the memory-child attachment signal — gates the SAVE
        // instruction (all three frameworks) independent of `userMemory`.
        // Omitted unless a real boolean so it never lands as `undefined`.
        ...(typeof raw.memoryAttached === "boolean" ? { memoryAttached: raw.memoryAttached } : {}),
        // cross-app-profile T7: the resolved profile access + recall sections.
        // `profileAccess` is an explicit enum allowlist (an out-of-enum string —
        // e.g. `'write'` — is dropped, not coerced), mirroring the fail-closed
        // mint-claim check; `profileSections` drops malformed entries. Both
        // omitted when absent so they never land as `undefined`.
        ...(raw.profileAccess === "read" || raw.profileAccess === "read-write"
          ? { profileAccess: raw.profileAccess }
          : {}),
        ...(profileSections ? { profileSections } : {}),
        ...(firstImpression ? { firstImpression } : {}),
        // guuey#901: the OAuth servers' availability this turn — absent unless
        // at least one well-formed entry arrived.
        ...(mcpAvailability ? { mcpAvailability } : {}),
        // guuey#456 B4: the app-resources count — only a POSITIVE integer
        // lands (0 / negative / fractional / non-number is dropped, matching
        // the Router's only-when->0 write), so "no resources" is always the
        // ABSENT field, never a 0 the renderers would have to re-gate.
        ...(typeof raw.resourceCount === "number" &&
        Number.isInteger(raw.resourceCount) &&
        raw.resourceCount > 0
          ? { resourceCount: raw.resourceCount }
          : {}),
        // guuey#630: the ggui-rail-armed signal — gates the host's
        // first-impression push (guuey#3413 removed its prompt section). Omitted unless a real boolean so it
        // never lands as `undefined` (and a missing field reads as NO rail,
        // fail-closed: never promise a card the turn cannot draw).
        ...(typeof raw.gguiAttached === "boolean" ? { gguiAttached: raw.gguiAttached } : {}),
        // The catalogs the client draws: the well-formed ids alone, under the
        // one bound the Router writes with; omitted when none survives.
        ...(clientCatalogs ? { clientCatalogs } : {}),
        // The per-turn withheld tools: only well-formed `{server, tool}` entries
        // (both non-empty strings) land, carrying those two fields alone; the
        // field is omitted unless at least one survives, so an older Router's
        // invoke and a malformed one both read as the full catalog.
        ...(withheldTools.length > 0 ? { withheldTools } : {}),
        // The welcome card the Router already drew: kept only when every field
        // is well-formed, so a malformed one reads as "no card was drawn".
        ...(firstImpressionShown ? { firstImpressionShown } : {}),
        // The pause offer and the resume: each kept only when well formed,
        // otherwise absent (never thrown), so a malformed one reads as an
        // ordinary turn that cannot pause.
        ...(suspend ? { suspend } : {}),
        ...(resume ? { resume } : {}),
        // The offer to end the conversation: any object reads as the offer
        // (reduced to `{}`, its only shape today); anything else is no offer.
        ...(isObject(raw.threadClose) ? { threadClose: {} } : {}),
        // The turn's durable thread, as data: kept only when a non-empty
        // string, otherwise absent (never thrown), so a stateless invoke and an
        // older Router's invoke both read with no thread id.
        ...(typeof raw.threadId === "string" && raw.threadId.length > 0 ? { threadId: raw.threadId } : {}),
        // The turn's images: all well formed, or none (see parseAttachments).
        ...(attachments ? { attachments } : {}),
        // Thread resume (guuey#3407 B3): kept only when well formed, otherwise absent, which is today exactly.
        ...(cliSession ? { cliSession } : {}),
        // Context the person's app attached to this message: text blocks only; omitted when none.
        ...(turnContext?.ok && turnContext.value.length > 0 ? { turnContext: turnContext.value } : {}),
        // The conversation's session context, on a delivery turn only.
        ...(sessionContext?.ok ? { sessionContext: sessionContext.value } : {}),
        // The message's parts (every block kind but text and image): all well formed, or none (see parseInvokeParts).
        ...(parts ? { parts } : {}),
      };
    }
    case "shutdown":
      return { type: "shutdown" };
    default:
      // guuey#3434: a type a NEWER Router may send. Returned, never thrown; a
      // line with no string `type` is malformed and still throws.
      if (typeof raw.type === "string") return { type: "unknown", rawType: raw.type };
      throw new Error("control line has no string `type`");
  }
}

export function isText(e: ParsedEvent): e is TextEvent {
  return e.type === "text";
}
export function isDone(e: ParsedEvent): e is DoneEvent {
  return e.type === "done";
}
export function isError(e: ParsedEvent): e is ErrorEvent {
  return e.type === "error";
}
export function isNative(e: ParsedEvent): e is NativeEvent {
  return e.type === "native";
}
export function isHello(e: ParsedEvent): e is WorkerHelloEvent {
  return e.type === "hello";
}
export function isSuspend(e: ParsedEvent): e is SuspendEvent {
  return e.type === "suspend";
}

export function isUnknownEvent(e: ParsedEvent): e is UnknownEvent {
  return e.type === "unknown";
}

/**
 * Router-side typed interpreter: validate one NDJSON event line (Worker→Router,
 * fd 3). Mirror of {@link parseControl}: a malformed line throws (never a silent
 * skip), and a well-formed line of a type this release does not know is returned
 * as an {@link UnknownEvent} (guuey#3434), which a reader skips within its own
 * bounds.
 */
export function readEvent(line: string): ParsedEvent {
  let raw: JsonValue;
  try {
    raw = JSON.parse(line) as JsonValue;
  } catch {
    throw new Error(`non-JSON event line: ${line.slice(0, 200)}`);
  }
  if (!isObject(raw)) {
    throw new Error(`event line is not an object: ${line.slice(0, 200)}`);
  }
  switch (raw.type) {
    case "text": {
      if (typeof raw.text !== "string") throw new Error("text event missing string `text`");
      return { type: "text", text: raw.text };
    }
    case "done": {
      const stopReason: StopReason =
        raw.stopReason === "max_turns" || raw.stopReason === "error" ? raw.stopReason : "end_turn";
      const result = typeof raw.result === "string" ? raw.result : "";
      const endThread = parseEndThread(raw.endThread);
      return { type: "done", stopReason, result, ...(endThread ? { endThread } : {}) };
    }
    case "error": {
      const message = typeof raw.message === "string" ? raw.message : "unknown worker error";
      return { type: "error", message };
    }
    case "native": {
      if (typeof raw.framework !== "string") {
        throw new Error("native event missing string `framework`");
      }
      if (raw.event === undefined) {
        throw new Error("native event missing `event`");
      }
      return { type: "native", framework: raw.framework, event: raw.event };
    }
    case "hello": {
      if (typeof raw.framework !== "string") {
        throw new Error("hello event missing string `framework`");
      }
      const sdkName = typeof raw.sdkName === "string" ? raw.sdkName : null;
      const sdkVersion = typeof raw.sdkVersion === "string" ? raw.sdkVersion : null;
      // Additive-optional: kept only as a list of strings; any other shape reads as none.
      const caps = raw.capabilities;
      const capabilities =
        Array.isArray(caps) && caps.every((c): c is string => typeof c === "string") ? caps : undefined;
      // Thread resume (guuey#3407 B3): the whole block well formed, or none. A Router that sees the capability without
      // the block reads it as a host fault, never as a measure.
      const cliSession = parseHelloCliSession(raw.cliSession);
      // SDK thread resume (guuey#3517): the same rule for an SDK's own session store, parsed here and nowhere else.
      const session = parseHelloSdkSession(raw.session);
      // Design v7 D1: the per-part states. An array of strings is kept, each unknown name read as "unknown" (never
      // dropping the array, so a later worker's state is not read as "no ack"); anything else reads as absent. The
      // length is checked against the invoke by the reader that holds it (the Router's gate).
      const parts = parseHelloParts(raw.parts);
      return {
        type: "hello",
        framework: raw.framework,
        sdkName,
        sdkVersion,
        ...(capabilities !== undefined && capabilities.length > 0 ? { capabilities } : {}),
        ...(cliSession ? { cliSession } : {}),
        ...(session ? { session } : {}),
        ...(parts ? { parts } : {}),
      };
    }
    case "suspend": {
      if (typeof raw.envelope !== "string") {
        throw new Error("suspend event missing string `envelope`");
      }
      const ids = raw.askIds;
      if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string")) {
        throw new Error("suspend event `askIds` must be a list of strings");
      }
      return { type: "suspend", envelope: raw.envelope, askIds: ids };
    }
    default:
      // guuey#3434: a type a NEWER worker may emit. Returned, never thrown; a
      // line with no string `type` is malformed and still throws.
      if (typeof raw.type === "string") return { type: "unknown", rawType: raw.type };
      throw new Error("event line has no string `type`");
  }
}

/**
 * An invoke's `firstImpressionShown`, reduced to its three fields: a non-empty
 * `heading`, a string `message`, and `options` as an array of strings. Anything
 * else (a missing field, a wrong type, a non-string option) drops the whole
 * value, never part of it: the section must describe the card exactly or not
 * at all.
 */
function parseFirstImpressionShown(raw: unknown): FirstImpressionShown | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const heading: unknown = Reflect.get(raw, "heading");
  const message: unknown = Reflect.get(raw, "message");
  const options: unknown = Reflect.get(raw, "options");
  if (typeof heading !== "string" || heading.length === 0 || typeof message !== "string") return undefined;
  if (!Array.isArray(options)) return undefined;
  const labels: string[] = [];
  for (const option of options) {
    if (typeof option !== "string") return undefined;
    labels.push(option);
  }
  return { heading, message, options: labels };
}

/** The well-formed entries of an invoke's `withheldTools`, each reduced to `{server, tool}`; anything else is dropped. */
function parseWithheldTools(raw: unknown): WithheldTool[] {
  if (!Array.isArray(raw)) return [];
  const out: WithheldTool[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const server: unknown = Reflect.get(entry, "server");
    const tool: unknown = Reflect.get(entry, "tool");
    if (typeof server === "string" && server.length > 0 && typeof tool === "string" && tool.length > 0) {
      out.push({ server, tool });
    }
  }
  return out;
}

/**
 * A `done`'s request to end the conversation, reduced to its two fields: kept
 * only when both are strings that pass {@link endThreadProblem}. Anything else
 * is dropped (never thrown), so a malformed request ends the turn as an
 * ordinary one.
 */
function parseEndThread(v: JsonValue | undefined): EndThread | undefined {
  if (!isObject(v)) return undefined;
  const { code, message } = v;
  if (typeof code !== "string" || typeof message !== "string") return undefined;
  const request: EndThread = { code, message };
  return endThreadProblem(request) === undefined ? request : undefined;
}
