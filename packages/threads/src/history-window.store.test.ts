/**
 * guuey#4130: the 40-row history window is gone. `loadHistory(threadId)` with no `limit` reads the newest rows up to a
 * text budget, growing through HISTORY_READ_WINDOWS; an explicit `limit` keeps its exact rows; a short answer from the
 * port ends the read; the text and row stops are reported through `onHistoryBound`.
 *
 * Mutants (each one edit to `store.ts`, run against the row named; each must turn it red):
 *   H1  the default restored to one 40-row read                       -> "a 60-row thread replays all 60 rows"
 *   H2  the growth stopped after its first window                     -> "a long thread grows through the windows ..."
 *   H3  the text measure counting card rows                           -> "card rows carry no text into the budget"
 *   H4  the row ceiling removed                                       -> "the row ceiling stops a thread of 5,000 short rows ..."
 *   (The Router's mutants R1-R3, the byte budget, the per-framework budget and the window line, are listed beside its tests in
 *   chat-history-bound.test.ts.)
 *   H5  a short answer treated as "keep growing"                      -> "a binding that answers short ends the read there"
 */
import { describe, expect, it } from "vitest";
import { InMemoryThreadPersistence } from "./in-memory.js";
import type { ThreadMessageRow } from "./rows.js";
import {
  DEFAULT_HISTORY_TEXT_BYTES,
  HISTORY_READ_WINDOWS,
  ThreadStore,
  historyTextBytes,
  type HistoryReadBound,
} from "./store.js";

const THREAD = "thr_4130";
const AT = "2026-12-05T00:00:00.000Z";

/** The in-memory binding, counting its reads, with an optional ceiling on one answer (a capped binding, like HTTP's 200). */
class CountingPersistence extends InMemoryThreadPersistence {
  readonly asked: number[] = [];

  constructor(private readonly answerCeiling?: number) {
    super();
  }

  override async listRecentMessages(threadId: string, limit: number): Promise<ThreadMessageRow[]> {
    this.asked.push(limit);
    if (this.asked.length > HISTORY_READ_WINDOWS.length + 1) throw new Error("the history read did not stop growing");
    const rows = await super.listRecentMessages(threadId, limit);
    return this.answerCeiling === undefined ? rows : rows.slice(-this.answerCeiling);
  }
}

async function seed(db: InMemoryThreadPersistence, count: number, rowOf: (seq: number) => Partial<ThreadMessageRow> = () => ({})): Promise<void> {
  for (let seq = 1; seq <= count; seq++) {
    await db.putMessage({
      threadId: THREAD,
      seq,
      userId: "u1",
      clientMessageId: `cm_${seq}`,
      at: AT,
      kind: "text",
      authorRole: "user",
      text: `message ${seq}`,
      ...rowOf(seq),
    });
  }
}

describe("guuey#4130: loadHistory with no limit reads by text, not 40 rows", () => {
  it("a 60-row thread replays all 60 rows, newest last, in one 64-row read", async () => {
    const db = new CountingPersistence();
    await seed(db, 60);
    const history = await new ThreadStore(db).loadHistory(THREAD);
    expect(history).toHaveLength(60);
    expect(history[0]?.seq).toBe(1);
    expect(history[59]?.seq).toBe(60);
    expect(db.asked).toEqual([64]);
  });

  it("a long thread grows through the windows until the rows carry the text budget, and says so", async () => {
    const db = new CountingPersistence();
    const big = "x".repeat(1_000); // 1,000 bytes a row: 256 rows carry 256,000 bytes, 1,024 rows carry 1,024,000
    await seed(db, 3_000, () => ({ text: big }));
    const bounds: HistoryReadBound[] = [];
    const history = await new ThreadStore(db, { onHistoryBound: (b) => bounds.push(b) }).loadHistory(THREAD);
    expect(db.asked).toEqual([64, 256, 1_024]);
    expect(history).toHaveLength(1_024);
    expect(history[history.length - 1]?.seq).toBe(3_000);
    expect(bounds).toEqual([{ reason: "text", rowsRead: 1_024, textBytes: 1_024_000, window: 1_024 }]);
  });

  it("a smaller budget (an agent with no resumed session) stops sooner", async () => {
    const db = new CountingPersistence();
    await seed(db, 3_000, () => ({ text: "x".repeat(1_000) }));
    const bounds: HistoryReadBound[] = [];
    const history = await new ThreadStore(db, { historyTextBudget: 65_536, onHistoryBound: (b) => bounds.push(b) }).loadHistory(THREAD);
    expect(db.asked).toEqual([64, 256]);
    expect(history).toHaveLength(256);
    expect(bounds[0]?.reason).toBe("text");
  });

  it("the row ceiling stops a thread of 5,000 short rows after the 4,096 step, and says so", async () => {
    const db = new CountingPersistence();
    await seed(db, 5_000);
    const bounds: HistoryReadBound[] = [];
    const history = await new ThreadStore(db, { onHistoryBound: (b) => bounds.push(b) }).loadHistory(THREAD);
    expect(db.asked).toEqual([...HISTORY_READ_WINDOWS]);
    expect(history).toHaveLength(4_096);
    expect(history[history.length - 1]?.seq).toBe(5_000);
    expect(bounds).toHaveLength(1);
    expect(bounds[0]?.reason).toBe("rows");
    expect(bounds[0]?.window).toBe(4_096);
  });

  it("a binding that answers short ends the read there, with no report: its ceiling is its own (HTTP's 200 rows)", async () => {
    const db = new CountingPersistence(200);
    await seed(db, 1_000);
    const bounds: HistoryReadBound[] = [];
    const history = await new ThreadStore(db, { onHistoryBound: (b) => bounds.push(b) }).loadHistory(THREAD);
    expect(db.asked).toEqual([64, 256]);
    expect(history).toHaveLength(200);
    expect(history[history.length - 1]?.seq).toBe(1_000);
    expect(bounds).toEqual([]);
  });

  it("card rows carry no text into the budget: the read keeps growing past them", async () => {
    const db = new CountingPersistence();
    // 64 newest rows are cards (large, no model text), then plain text rows: the budget is not met by cards.
    await seed(db, 400, (seq) => (seq > 336 ? { kind: "card", authorRole: "agent", text: "c".repeat(20_000) } : {}));
    const history = await new ThreadStore(db).loadHistory(THREAD);
    expect(db.asked).toEqual([64, 256, 1_024]);
    expect(history).toHaveLength(336);
  });

  it("twin: an explicit limit is exactly that many rows, one read, no growth, no report", async () => {
    const db = new CountingPersistence();
    await seed(db, 100);
    const bounds: HistoryReadBound[] = [];
    const history = await new ThreadStore(db, { onHistoryBound: (b) => bounds.push(b) }).loadHistory(THREAD, 40);
    expect(history).toHaveLength(40);
    expect(history[0]?.seq).toBe(61);
    expect(db.asked).toEqual([40]);
    expect(bounds).toEqual([]);
  });

  it("the measure is UTF-8 bytes, and the default budget is the one 512 KiB constant", () => {
    expect(historyTextBytes("한")).toBe(3);
    expect(historyTextBytes(null)).toBe(0);
    expect(DEFAULT_HISTORY_TEXT_BYTES).toBe(524_288);
  });
});
