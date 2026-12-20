/**
 * The pod's error-envelope wire codes, TRANSCRIBED.
 *
 * The source of truth is the runtime's own private module
 * (`backend/services/nocode-runtime/src/error-codes.ts`). This package is
 * published to npm and cannot take a `@guuey-private` dependency, so it keeps
 * its own copy — the same arrangement as {@link GUEST_HEADER} in
 * `./web-adapters.ts` and `@guuey/host`'s mirrored fs-contract constants. The
 * copies are not trusted to prose alone: `agent-client-codes.sync.test.ts` in
 * the runtime package (which can import BOTH) asserts they stay identical, so
 * renaming a code on either side fails that test rather than silently breaking
 * a client branch.
 *
 * WIRE CONTRACT (what these codes appear in):
 *
 *  - a pre-stream refusal — `{ "code": …, "message": … }` with an HTTP status,
 *    parsed into {@link AgentResponseError};
 *  - an in-band failure — `event: error` / `data: { code, message }`, surfaced
 *    as `useAgentInvoke`'s `errorCode`.
 *
 * Both channels carry the SAME vocabulary, which is why one mirror serves them.
 */
export const AGENT_ERROR_CODES = {
  /** No usable identity on a surface that requires one. */
  UNAUTHORIZED: "UNAUTHORIZED",
  /** The invoke body did not parse / validate. */
  INVALID_REQUEST: "INVALID_REQUEST",
  /** The builder turned anonymous access off for this agent. */
  GUEST_ACCESS_DISABLED: "GUEST_ACCESS_DISABLED",
  /** A guest is over the agent's per-guest daily message limit. A 429; sign in or try tomorrow. */
  GUEST_RATE_LIMITED: "GUEST_RATE_LIMITED",
  /**
   * The agent's daily total of guest messages, across all its guests, is spent.
   * A 429; sign in or try tomorrow. Not retried — the same request meets the
   * same refusal until the day turns.
   */
  GUEST_APP_RATE_LIMITED: "GUEST_APP_RATE_LIMITED",
  /**
   * Guest chat is briefly unavailable: the agent could not yet read its own
   * access settings. A 503 carrying a `Retry-After` hint, guests only (a
   * signed-in caller is unaffected). Not retried by this SDK; the reader's own
   * retry is the retry.
   */
  GUEST_POLICY_UNAVAILABLE: "GUEST_POLICY_UNAVAILABLE",
  /**
   * The agent's own definition declares `auth: 'required'` and the caller is
   * anonymous — sign in and retry with a bearer. The snapshot-declared twin of
   * {@link AGENT_ERROR_CODES.GUEST_ACCESS_DISABLED} (the app-record runtime
   * override); either gate can refuse.
   */
  AUTH_REQUIRED: "AUTH_REQUIRED",
  /** The caller (or the app) is out of plan allowance — the upgrade prompt. */
  QUOTA_EXCEEDED: "QUOTA_EXCEEDED",
  /** The app hit its builder-set managed spend cap. */
  MANAGED_SPEND_CAP: "MANAGED_SPEND_CAP",
  /**
   * The invoke's images broke the runtime's rules (guuey#2293): a type off the allowlist, too many, one too large, or a
   * link it would not fetch (a guest's link, one it could not read). A 400 before the stream; nothing was run or stored.
   * Not retried: the same images meet the same refusal.
   */
  ATTACHMENTS_INVALID: "ATTACHMENTS_INVALID",
  /**
   * The pod is at its concurrent-turn cap (scaling S1-F3). A 503 carrying a
   * `Retry-After` hint, and one of the two capacity codes
   * {@link fetchStreamTransport} retries by itself (with a pre-stream
   * {@link AGENT_ERROR_CODES.WORKER_POD_RESOURCE_EXHAUSTED}) — see
   * `withSaturationRetry` for the shared wait rule and budget.
   */
  POD_SATURATED: "POD_SATURATED",
  /**
   * The pod took SIGTERM and refuses NEW turns while in-flight ones finish.
   * Also a 503 + `Retry-After`, but deliberately NOT auto-retried (the
   * endpoint pull re-routes the next request; retrying into the same pod is
   * the one thing guaranteed not to help).
   */
  DRAINING: "DRAINING",
  /** Refused for this caller — e.g. the link-prompt dismiss route's byo-only rule. */
  FORBIDDEN: "FORBIDDEN",
  /**
   * The consent-answer door's deny==miss (guuey#207): the `AgHitlAnswer` names
   * an ask this pod did not mint (wrong app, a thread the caller does not
   * own, or a pod that takes no profile consent). Never an existence oracle.
   */
  NOT_FOUND: "NOT_FOUND",
  /** The turn ran past the pod's wall-clock budget. */
  TIMEOUT: "TIMEOUT",
  /**
   * The turn's Worker was killed by its own per-turn memory bound (guuey#745):
   * that turn failed alone, the agent and every other conversation are fine.
   * Not retried — the same request would meet the same bound; the reader
   * copy says what to change.
   */
  WORKER_MEMORY_LIMIT: "WORKER_MEMORY_LIMIT",
  /**
   * The turn hit a temporary capacity limit and was stopped safely; the agent
   * and every other conversation are fine. Mid-turn it is the in-band
   * `event: error`; before the stream it is a 503 carrying a `Retry-After`
   * hint. Transient: before the stream it is retried by this SDK exactly like
   * {@link AGENT_ERROR_CODES.POD_SATURATED} (the `Retry-After` wait, the same
   * shared budget; guuey#2605); mid-turn it is never re-sent, the reader's own
   * retry is the retry. The message is reader copy.
   */
  WORKER_POD_RESOURCE_EXHAUSTED: "WORKER_POD_RESOURCE_EXHAUSTED",
  /**
   * The model provider refused the agent's own configuration (guuey#1652):
   * an invalid or revoked key, a billing or account hold, a verification
   * gate, a model the key cannot reach. The agent's builder fixes it; not
   * retried, since the same request meets the same refusal. The message is
   * reader copy that names no provider, key or fault.
   */
  AGENT_UNAVAILABLE: "AGENT_UNAVAILABLE",
  /**
   * The model's safety filter withheld the reply. Not a platform error;
   * not retried. The message is reader copy that names no provider and no
   * reason.
   */
  CONTENT_BLOCKED: "CONTENT_BLOCKED",
  /**
   * The turn stopped without writing a reply: the model closed on an abnormal
   * finish (an output-token stop, an exceeded context window, a malformed tool
   * call) before any answer content. Not a platform error. The message is
   * reader copy that names no provider and no reason. The reader may retry;
   * nothing is resent automatically.
   */
  NO_REPLY: "NO_REPLY",
  /**
   * The conversation is still answering a message — this one, or another of
   * the user's conversations with the same agent. A 409 carrying a
   * `Retry-After` hint. Refused before the turn was admitted, so the SDK's
   * web transport retries it ONCE after the hint (`withSaturationRetry`);
   * a conversation still busy then surfaces it. The message names the case.
   */
  SESSION_BUSY: "SESSION_BUSY",
  /**
   * The conversation is briefly unavailable. A 503 carrying a `Retry-After`
   * hint. The SDK's web transport re-sends it only when the body says
   * `resendSafe: true` (the Router's word that nothing was admitted or
   * written), on its own budget (`withSaturationRetry`: the hint, but at least
   * all waited so far plus 1 s, within 15 s of waiting); a conversation still unavailable
   * then surfaces it. Without the marker it surfaces at once.
   */
  SESSION_UNAVAILABLE: "SESSION_UNAVAILABLE",
  /**
   * This message was already received (its request key already has a turn).
   * A 409 whose body adds `state`. Not retried.
   */
  DUPLICATE_REQUEST: "DUPLICATE_REQUEST",
  /** The supplied session belongs to a different conversation. A 409; not retried. */
  SESSION_CONFLICT: "SESSION_CONFLICT",
  /**
   * The connection to the conversation broke after the message was sent, so
   * whether it was answered is unknown. A 502, or an in-band failure. Never
   * retried: check the conversation before sending the message again.
   */
  RELAY_INTERRUPTED: "RELAY_INTERRUPTED",
  /**
   * The turn was cut off before it finished, for a reason on the platform's
   * side: an in-band failure after some of the reply may have streamed. Not a
   * fault of the request or of the agent. The text already written stays; not
   * retried by this SDK, the reader's own retry is the retry. The code names
   * what the reader saw, not the cause.
   */
  TURN_INTERRUPTED: "TURN_INTERRUPTED",
  /**
   * The agent cannot take conversations right now: the platform has nowhere to run it. A 503 before the stream,
   * sometimes with `Retry-After`. Not retried automatically; the builder or the platform fixes it, not the reader.
   */
  EXECUTION_UNPLACED: "EXECUTION_UNPLACED",
  /**
   * This conversation can't continue right now: the platform is not serving it on this agent's own runtime. A 409
   * before the stream, with an advisory `Retry-After` (60 s). Not resend-safe and not retried by this SDK; the
   * reader's own retry, later, is the retry.
   */
  CONVERSATION_UNAVAILABLE: "CONVERSATION_UNAVAILABLE",
  /**
   * A resume (an invoke carrying `resume: { answers }`) could not run: the
   * paused request it answers is gone, expired, superseded, already answered,
   * or the agent could not continue it. Nothing the paused run would have
   * done has run. A 409 before the stream, or the in-band `event: error`.
   * Show the paused request as information and let the reader type instead.
   */
  RESUME_REFUSED: "RESUME_REFUSED",
  /**
   * A turn sent with no text (`kind: "context-only"`) reached an agent that no longer accepts it
   * (it was redeployed without it). Nothing was answered. Send the turn again with text.
   */
  INPUT_KIND_NOT_DECLARED: "INPUT_KIND_NOT_DECLARED",
  /** A guuey-side dependency failed (not the agent's own code). */
  PLATFORM_ERROR: "PLATFORM_ERROR",
  /** Unclassified pod failure. */
  INTERNAL: "INTERNAL",
} as const;

/** One of the pod's wire codes — see {@link AGENT_ERROR_CODES}. */
export type AgentErrorCode = (typeof AGENT_ERROR_CODES)[keyof typeof AGENT_ERROR_CODES];

/**
 * CLIENT-originated failure codes — minted by THIS SDK, never by the pod.
 *
 * Deliberately a SEPARATE constant from {@link AGENT_ERROR_CODES}: that
 * object is a transcribed mirror of the runtime's wire vocabulary, guarded by
 * the runtime-side `agent-client-codes.sync.test.ts` — adding a code the pod
 * never emits there would both break the sync guard and lie about the wire.
 * These codes surface through the SAME `errorCode` channel (it is a plain
 * `string` for exactly this kind of growth), so consumers branch the same
 * way; the split exists so each vocabulary keeps one honest owner.
 */
export const CLIENT_ERROR_CODES = {
  /**
   * The SSE stream went byte-silent mid-turn and bounded history probes never
   * found the finished reply (guuey#192's stall watchdog giving up). The turn
   * is over (`status` returns to `ready`); a retry or a reload may still find
   * the reply if the backend completes later.
   */
  STREAM_STALLED: "STREAM_STALLED",
  /**
   * The SSE stream CLOSED before the turn's `done` frame, and one history
   * probe did not find the finished reply. The pod sends `done` on every
   * path where the client is still connected (a success, a failure, the
   * ceiling), so a close without one means the connection was cut: a proxy
   * or a pod restart, say. The turn is over (`status` returns to `ready`);
   * a retry or a reload may still find the reply if the backend completes it.
   */
  STREAM_TRUNCATED: "STREAM_TRUNCATED",
  /**
   * A RESUMED thread's history read was refused (401 after the one
   * forceRefresh retry) — the persisted threadId exists but the CURRENT
   * identity cannot read it (guuey#413: the identity-drift face; an
   * expired-and-unrefreshable session is the benign sibling). Surfaced
   * LOUDLY instead of the silent fresh-looking boot: the transcript the
   * user expects exists and cannot be shown, which is an ERROR, not an
   * empty chat. Sends still work (the pod may fork a fresh thread) — the
   * error names why the history is missing.
   */
  THREAD_HISTORY_UNAVAILABLE: "THREAD_HISTORY_UNAVAILABLE",
  /**
   * The send carried parts the rules refuse (too many images or recordings, one too large, the turn's inline parts too
   * large together, not base64, no media type, a link that is not `https`, an uploaded file without an id or before
   * the conversation started), or parts request shape 1 cannot carry on a turn that must go as shape 1 (the agent's
   * runtime parses no newer shape). Nothing was sent; `error` names the part and the rule. The host can judge a list
   * before sending (`validateUserParts`).
   */
  PARTS_INVALID: "PARTS_INVALID",
  /**
   * The turn carried parts and the agent's runtime did not acknowledge every one of them on its `session` frame: the
   * agent does not take that kind, or its runtime predates it (and would parse it and ignore it). The turn is ended at
   * once, before any reply, rather than answered without the part. Sending again without the parts works.
   */
  PARTS_UNSUPPORTED: "PARTS_UNSUPPORTED",
  /**
   * The send carried a turn context the server would refuse: more than `TURN_CONTEXT_MAX_BLOCKS` blocks, a block that
   * is not `{ type: "text", text }`, a text that is not a string, or more than `TURN_CONTEXT_MAX_BYTES` bytes in all.
   * Nothing was sent; `error` names the rule. The host can judge a list before sending (`validateTurnContext`).
   */
  TURN_CONTEXT_INVALID: "TURN_CONTEXT_INVALID",
  /**
   * A turn without text (guuey#2549, `SendOptions.inputKind`) was refused by
   * the agent's runtime before it started: the agent does not take such a turn
   * here, or not yet (an agent with its own code takes one only after it has
   * declared the kind, and a runtime that predates input kinds never does).
   * Nothing was stored or answered; sending the turn with a few words works.
   * `error` keeps the runtime's own message.
   */
  INPUT_KIND_NOT_ADVERTISED: "INPUT_KIND_NOT_ADVERTISED",
  /**
   * The app was asleep and did not wake within this SDK's wake budget
   * (guuey#2453): `withColdStartRetry` gave up and threw a
   * `WakeTimedOutError` carrying this code and the latest waking refusal.
   * Only the budget ending mints it: a waking refusal that surfaces without a
   * budget (`coldStartRetry: false`) stays a code-less 503. Nothing reached
   * the agent and nothing is broken, it was only slow; sending again usually
   * finds it awake. `error` is `WAKE_TIMED_OUT_MESSAGE`, never the bare status
   * line.
   */
  WAKE_TIMED_OUT: "WAKE_TIMED_OUT",
  /**
   * A one-shot call (`deleteThread`, the card relays, `dismissLinkPrompt`,
   * `mergeGuestThreads`, `fetchThreadHistory`) was cancelled by the caller's
   * own `signal` (guuey#2492). Nothing more is sent; a request already in
   * flight is aborted, so the server may or may not have acted on it.
   */
  REQUEST_ABORTED: "REQUEST_ABORTED",
  /**
   * A one-shot call ran past the caller's `timeoutMs` (guuey#2492) and was
   * abandoned: the request in flight is aborted, so the server may or may not
   * have acted on it.
   */
  REQUEST_TIMEOUT: "REQUEST_TIMEOUT",
  /**
   * The message was not sent: this conversation already holds its most messages waiting for a reply (the server's
   * `SESSION_BUSY` refusal with reason `queue_full`). Refused before anything was stored, and not retried; sending
   * again once a reply arrives works. `error` keeps the server's own message.
   */
  QUEUE_FULL: "QUEUE_FULL",
  /**
   * A message that was waiting for its turn was not run (the queue wire's E4 and E6): the server said so before the
   * turn started, or the connection ended while it waited. Nothing was stored; Retry sends it again under the same
   * key. `error` keeps the server's own message when it sent one.
   */
  NOT_RUN: "NOT_RUN",
} as const;

/** One of this SDK's client-originated codes — see {@link CLIENT_ERROR_CODES}. */
export type ClientErrorCode = (typeof CLIENT_ERROR_CODES)[keyof typeof CLIENT_ERROR_CODES];
