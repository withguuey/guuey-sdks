/**
 * Turn ownership: which execution may write a thread's rows right now.
 *
 * A turn that may be moved between workers claims the thread with a
 * {@link TurnOwner} (an execution id plus a fence number that only grows) and
 * then writes through a guarded view of the persistence port. Each guarded
 * write lands only while the stored owner is still exactly that pair, so a
 * late writer from a superseded execution is refused instead of interleaving
 * its rows with the new owner's.
 *
 * A write without a guard is today's write, always: an unguarded caller is
 * never conditioned on the owner, and nothing ever clears the owner.
 */
import type { ThreadClosure, ThreadPersistencePort, TurnOwner } from "./rows.js";
import type { TitleWrite } from "./title.js";

/** A guarded write refused because the thread's stored owner is not the guard. */
export class TurnOwnerSupersededError extends Error {
  readonly code = "TURN_OWNER_SUPERSEDED";
  constructor(readonly threadId: string) {
    super(`thread ${threadId} is owned by another turn`);
    this.name = "TurnOwnerSupersededError";
  }
}

/** A claim or a guarded write asked of a binding that cannot condition its writes on the owner. */
export class TurnOwnerGuardUnsupportedError extends Error {
  readonly code = "TURN_OWNER_GUARD_UNSUPPORTED";
  constructor(readonly binding: string) {
    super(`${binding} cannot condition thread writes on a turn owner`);
    this.name = "TurnOwnerGuardUnsupportedError";
  }
}

/** Reject an owner a binding could not store faithfully: an empty execution id or a fence that is not a safe non-negative integer. */
export function assertTurnOwner(owner: TurnOwner): void {
  if (typeof owner.executionId !== "string" || owner.executionId.length === 0) {
    throw new TypeError("turn owner: executionId must be a non-empty string");
  }
  if (!Number.isSafeInteger(owner.fenceSeq) || owner.fenceSeq < 0) {
    throw new TypeError("turn owner: fenceSeq must be a safe non-negative integer");
  }
}

/** Whether a binding declares owner-conditioned writes AND can claim. */
export function supportsTurnOwner(db: ThreadPersistencePort): boolean {
  return db.turnOwnerGuards === true && db.claimTurnOwner !== undefined;
}

/** View → the port it guards, so a view of a view guards the base once, with the newer pair only. */
const baseOfView = new WeakMap<ThreadPersistencePort, ThreadPersistencePort>();

/**
 * A view of `db` whose every write carries `owner` as its guard, and whose
 * `createThread` is born claimed by `owner`. Reads pass through unchanged.
 * A new view per pair; a view of a view guards the underlying port.
 */
export function guardedThreadPersistence(db: ThreadPersistencePort, owner: TurnOwner): ThreadPersistencePort {
  const base = baseOfView.get(db) ?? db;
  const close = base.closeThread;
  const writeTitle = base.writeTitle;
  const claim = base.claimTurnOwner;
  const view: ThreadPersistencePort = {
    ...(base.rowBudget === undefined ? {} : { rowBudget: base.rowBudget }),
    ...(base.turnOwnerGuards === true ? { turnOwnerGuards: true as const } : {}),
    ...(claim === undefined ? {} : { claimTurnOwner: (threadId: string, next: TurnOwner) => claim.call(base, threadId, next) }),
    getThread: (threadId) => base.getThread(threadId),
    createThread: (row) => base.createThread(row, owner),
    incrementSeq: (threadId, preview, atIso) => base.incrementSeq(threadId, preview, atIso, owner),
    ...(close === undefined ? {} : { closeThread: (threadId: string, closure: ThreadClosure) => close.call(base, threadId, closure, owner) }),
    ...(writeTitle === undefined ? {} : { writeTitle: (threadId: string, write: TitleWrite) => writeTitle.call(base, threadId, write, owner) }),
    putMessage: (row) => base.putMessage(row, owner),
    listRecentMessages: (threadId, limit) => base.listRecentMessages(threadId, limit),
    findByClientMessageId: (threadId, clientMessageId) => base.findByClientMessageId(threadId, clientMessageId),
    getSnapshot: (threadId) => base.getSnapshot(threadId),
    putSnapshot: (row) => base.putSnapshot(row, owner),
  };
  baseOfView.set(view, base);
  return view;
}
