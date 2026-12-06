/**
 * `ThreadStore.adoptMintedThread`: the row for a thread id the execution door already minted. The id is never
 * replaced (unlike `ensureThread`): the row is created under it, or the row there is adopted only when it is this
 * person's open thread in this app, and refused otherwise. A racing create is read once more and decided the same way.
 */
import { describe, expect, it } from 'vitest';
import { ThreadStore, type ThreadRow, type TurnOwner } from './index.js';
import { InMemoryThreadPersistence } from './in-memory.js';

const T = 'minted-thread-1';
const TURN = { threadId: T, userId: 'g_owner', appId: 'app_1', region: 'us-east-1' };
const OWNER: TurnOwner = { executionId: 'a'.repeat(64), fenceSeq: 4 };

function rowOf(over: Partial<ThreadRow>): ThreadRow {
  const at = '2026-12-01T00:00:00.000Z';
  return {
    id: T,
    userId: 'g_owner',
    appId: 'app_1',
    servingRegion: 'eu-west-1',
    title: 'Earlier title',
    status: 'active',
    pinned: false,
    lastSeq: 5,
    lastMessageAt: at,
    lastMessagePreview: 'earlier',
    threadMode: 'single',
    createdAt: at,
    updatedAt: at,
    ...over,
  };
}

/** A binding whose create first lets `racer` land under the same id (when given), then refuses, as a conditional create does. */
class RacingCreate extends InMemoryThreadPersistence {
  constructor(
    private readonly racer: ThreadRow | undefined,
    private readonly refusal: Error,
  ) {
    super();
  }

  override async createThread(): Promise<void> {
    if (this.racer !== undefined) this.threads.set(this.racer.id, this.racer);
    throw this.refusal;
  }
}

describe('ThreadStore.adoptMintedThread', () => {
  it('no row: creates the row under exactly the minted id, with ensureThread defaults', async () => {
    const db = new InMemoryThreadPersistence();
    expect(await new ThreadStore(db).adoptMintedThread(TURN)).toBe('created');
    const row = db.threads.get(T);
    expect(row).toMatchObject({
      id: T,
      userId: 'g_owner',
      appId: 'app_1',
      servingRegion: 'us-east-1',
      title: 'New thread',
      status: 'active',
      pinned: false,
      lastSeq: 0,
      lastMessagePreview: '',
      threadMode: 'single',
    });
    expect(db.threads.size).toBe(1);
  });

  it('the same defaults as ensureThread: one row shape, two doors', async () => {
    const db = new InMemoryThreadPersistence();
    const store = new ThreadStore(db);
    await store.adoptMintedThread(TURN);
    const ensured = db.threads.get(await store.ensureThread({ userId: 'g_owner', appId: 'app_1', region: 'us-east-1' }));
    const minted = db.threads.get(T);
    const strip = (r: ThreadRow | undefined) => ({ ...r, id: undefined, createdAt: undefined, updatedAt: undefined, lastMessageAt: undefined });
    expect(strip(minted)).toEqual(strip(ensured));
  });

  it('this person, this app, open: adopted, and nothing is written', async () => {
    const db = new InMemoryThreadPersistence();
    const existing = rowOf({});
    db.threads.set(T, existing);
    expect(await new ThreadStore(db).adoptMintedThread(TURN)).toBe('adopted');
    expect(db.threads.get(T)).toBe(existing);
    expect(db.threads.get(T)).toEqual(rowOf({}));
  });

  it.each([
    ['another person', rowOf({ userId: 'g_intruder' })],
    ['another app', rowOf({ appId: 'app_2' })],
    ['closed', rowOf({ closedAt: '2026-12-02T00:00:00.000Z', closedCode: 'app:CHAT_FULL', closedMessage: 'full' })],
  ] as const)('a row of %s under the minted id: refused, and nothing is written', async (_label, row) => {
    const db = new InMemoryThreadPersistence();
    db.threads.set(T, row);
    expect(await new ThreadStore(db).adoptMintedThread(TURN)).toBe('refused');
    expect(db.threads.get(T)).toBe(row);
    expect(db.threads.size).toBe(1);
  });

  it('on a guarded view, a created row is born claimed by the turn', async () => {
    const db = new InMemoryThreadPersistence();
    expect(await new ThreadStore(db).forTurnOwner(OWNER).adoptMintedThread(TURN)).toBe('created');
    expect(db.turnOwners.get(T)).toEqual(OWNER);
  });

  it('on a guarded view, an adopted row keeps its stored owner (adoption writes nothing; the claim is separate)', async () => {
    const db = new InMemoryThreadPersistence();
    const earlier: TurnOwner = { executionId: 'b'.repeat(64), fenceSeq: 2 };
    db.threads.set(T, rowOf({}));
    db.turnOwners.set(T, earlier);
    expect(await new ThreadStore(db).forTurnOwner(OWNER).adoptMintedThread(TURN)).toBe('adopted');
    expect(db.turnOwners.get(T)).toEqual(earlier);
  });

  it('a racing create by the same person: the refused create is read once more and adopted', async () => {
    const db = new RacingCreate(rowOf({}), new Error('conditional create refused'));
    expect(await new ThreadStore(db).adoptMintedThread(TURN)).toBe('adopted');
    expect(db.threads.get(T)).toEqual(rowOf({}));
  });

  it('a racing create by another person: the refused create is read once more and refused', async () => {
    const db = new RacingCreate(rowOf({ userId: 'g_intruder' }), new Error('conditional create refused'));
    expect(await new ThreadStore(db).adoptMintedThread(TURN)).toBe('refused');
    expect(db.threads.get(T)?.userId).toBe('g_intruder');
  });

  it('a create that fails with no row there: the create error itself is rethrown', async () => {
    const refusal = new Error('store unavailable');
    const db = new RacingCreate(undefined, refusal);
    await expect(new ThreadStore(db).adoptMintedThread(TURN)).rejects.toBe(refusal);
    expect(db.threads.size).toBe(0);
  });

  it('an empty minted id is a caller fault: TypeError, nothing read or written', async () => {
    const db = new InMemoryThreadPersistence();
    await expect(new ThreadStore(db).adoptMintedThread({ ...TURN, threadId: '' })).rejects.toBeInstanceOf(TypeError);
    expect(db.threads.size).toBe(0);
  });
});
