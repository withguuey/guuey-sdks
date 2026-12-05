/**
 * Binding-agnostic behavioral contract for {@link ThreadPersistencePort}.
 * Every binding (in-memory here, guuey's hosted DynamoDB binding, your
 * own store) runs this SAME suite so "works in-memory" and "works on the
 * real thing" mean the same set of guarantees — the `@guuey/state`
 * contract-suite pattern (guuey#107).
 */
import { describe, expect, it } from "vitest";
import type { JsonValue } from "@silverprotocol/core";
import type { ThreadMessageRow, ThreadPersistencePort, ThreadRow, ThreadSnapshotRow, TurnOwner } from "../rows.js";
import { ThreadClosedError, threadClosure } from "../closed.js";
import { TURN_OWNER_EVICTED_EXECUTION_ID, TurnOwnerSupersededError } from "../turn-owner.js";
import { ThreadStore } from "../store.js";
import { DYNAMODB_ITEM_LIMIT_BYTES, DYNAMODB_ROW_BUDGET, dynamoItemBytes, dynamoNumberFits } from "../item-size.js";
import { DEFAULT_THREAD_TITLE, TITLE_MAX_ATTEMPTS, TITLE_MAX_GENERATIONS, type TitleWrite } from "../title.js";

export interface ThreadPersistenceHarness {
  port: ThreadPersistencePort;
  cleanup?: () => void | Promise<void>;
}

/** What the binding under test claims beyond the required port. */
export interface ThreadPersistenceContractOptions {
  /**
   * The binding implements `closeThread`: the suite then requires it and
   * holds it to the close contract (a closure is recorded once, and a closed
   * thread allocates no seq).
   */
  canClose?: boolean;
  /**
   * The binding implements `writeTitle` (guuey#2612): the suite then requires
   * it and holds it to the title contract — a claim takes its checkpoint and
   * one attempt in one conditional write, a record lands only on the claim it
   * answers, a set title wins, and the per-thread bounds hold.
   */
  canTitle?: boolean;
  /**
   * The binding declares `turnOwnerGuards` and implements `claimTurnOwner`:
   * the suite then holds it to the turn-owner contract — the claim's three
   * answers, a born-claimed create, every guarded write refused for a stale
   * owner and landing for the current one, an unguarded write never
   * conditioned, and an owner never cleared by any write.
   */
  canGuardTurnOwner?: boolean;
  /**
   * With `canGuardTurnOwner`, the binding also implements `evictTurnOwner`:
   * the suite then holds it to the evict contract — only the exact pair seen
   * is evicted, the fence is kept, the evicted holder and every stale fence
   * stay refused, the next higher fence claims, unguarded writes are
   * unchanged, and the marker is never a usable owner.
   */
  canEvictTurnOwner?: boolean;
}

function threadRow(id: string): ThreadRow {
  const now = "2026-08-07T00:00:00.000Z";
  return {
    id,
    userId: "g_contract",
    appId: "app_contract",
    servingRegion: "test-region",
    title: "New thread",
    status: "active",
    pinned: false,
    lastSeq: 0,
    lastMessageAt: now,
    lastMessagePreview: "",
    threadMode: "single",
    createdAt: now,
    updatedAt: now,
  };
}

async function withHarness(
  make: () => Promise<ThreadPersistenceHarness>,
  fn: (port: ThreadPersistencePort) => Promise<void>,
): Promise<void> {
  const h = await make();
  try {
    await fn(h.port);
  } finally {
    await h.cleanup?.();
  }
}

/**
 * Run the port contract against a binding. `make` must yield a FRESH,
 * empty store per call.
 */
export function runThreadPersistenceContractSuite(
  name: string,
  make: () => Promise<ThreadPersistenceHarness>,
  options: ThreadPersistenceContractOptions = {},
): void {
  describe(`ThreadPersistencePort contract — ${name}`, () => {
    if (options.canClose === true) {
      const closure = { code: "app:CHAT_FULL", message: "This chat is full.", at: "2026-08-07T00:00:05.000Z" };

      it("closeThread records the closure once; a second close is already_closed; a missing thread rejects", async () => {
        await withHarness(make, async (port) => {
          expect(port.closeThread).toBeTypeOf("function");
          if (port.closeThread === undefined) return;
          await port.createThread(threadRow("t1"));
          expect(await port.closeThread("t1", closure)).toBe("closed");
          expect(await port.closeThread("t1", { ...closure, code: "app:OTHER" })).toBe("already_closed");
          const t = await port.getThread("t1");
          expect(t && threadClosure(t)).toEqual(closure);
          // Closing is not archiving: the status the thread had is kept.
          expect(t?.status).toBe("active");
          await expect(port.closeThread("t-missing", closure)).rejects.toThrow();
        });
      });

      it("incrementSeq on a closed thread rejects with ThreadClosedError and allocates no seq", async () => {
        await withHarness(make, async (port) => {
          if (port.closeThread === undefined) throw new Error("canClose binding has no closeThread");
          await port.createThread(threadRow("t1"));
          expect(await port.incrementSeq("t1", "before", "2026-08-07T00:00:01.000Z")).toBe(1);
          await port.closeThread("t1", closure);
          await expect(port.incrementSeq("t1", "after", "2026-08-07T00:00:06.000Z")).rejects.toBeInstanceOf(ThreadClosedError);
          await expect(port.incrementSeq("t1", null, "2026-08-07T00:00:06.000Z")).rejects.toBeInstanceOf(ThreadClosedError);
          const t = await port.getThread("t1");
          expect(t?.lastSeq).toBe(1);
          expect(t?.lastMessagePreview).toBe("before");
        });
      });

      it("incrementSeq on a missing thread still rejects with something other than ThreadClosedError", async () => {
        await withHarness(make, async (port) => {
          const err = await port.incrementSeq("t-missing", "p", "2026-08-07T00:00:01.000Z").catch((e: unknown) => e);
          expect(err).toBeInstanceOf(Error);
          expect(err).not.toBeInstanceOf(ThreadClosedError);
        });
      });
    }

    if (options.canTitle === true) {
      describeTitleContract(make);
    }

    if (options.canGuardTurnOwner === true) {
      describeTurnOwnerContract(make, options);
      if (options.canEvictTurnOwner === true) describeTurnOwnerEvictContract(make, options);
    }

    it("creates and point-reads a thread; unknown ids read undefined", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        expect((await port.getThread("t1"))?.id).toBe("t1");
        expect(await port.getThread("t-missing")).toBeUndefined();
      });
    });

    it("rejects creating a thread id twice (conditional create)", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        await expect(port.createThread(threadRow("t1"))).rejects.toThrow();
      });
    });

    it("incrementSeq is monotonic from 1 and echoes the new value", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        expect(await port.incrementSeq("t1", "one", "2026-08-07T00:00:01.000Z")).toBe(1);
        expect(await port.incrementSeq("t1", "two", "2026-08-07T00:00:02.000Z")).toBe(2);
        const t = await port.getThread("t1");
        expect(t?.lastSeq).toBe(2);
        expect(t?.lastMessagePreview).toBe("two");
      });
    });

    it("incrementSeq(null) allocates the seq WITHOUT touching the preview", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        await port.incrementSeq("t1", "kept preview", "2026-08-07T00:00:01.000Z");
        expect(await port.incrementSeq("t1", null, "2026-08-07T00:00:02.000Z")).toBe(2);
        const t = await port.getThread("t1");
        expect(t?.lastMessagePreview).toBe("kept preview");
        expect(t?.lastMessageAt).toBe("2026-08-07T00:00:02.000Z");
      });
    });

    it("incrementSeq on a missing thread rejects (conditional update)", async () => {
      await withHarness(make, async (port) => {
        await expect(port.incrementSeq("t-missing", "p", "2026-08-07T00:00:01.000Z")).rejects.toThrow();
      });
    });

    it("putMessage rejects a duplicate (threadId, seq)", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        const row = {
          threadId: "t1",
          seq: 1,
          userId: "g_contract",
          clientMessageId: "c1",
          at: "2026-08-07T00:00:01.000Z",
          kind: "text" as const,
          authorRole: "user" as const,
          text: "hello",
        };
        await port.putMessage(row);
        await expect(port.putMessage({ ...row, clientMessageId: "c2" })).rejects.toThrow();
      });
    });

    it("listRecentMessages returns the most-recent `limit` rows in seq-ASC order", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        for (let seq = 1; seq <= 5; seq++) {
          await port.putMessage({
            threadId: "t1",
            seq,
            userId: "g_contract",
            clientMessageId: `c${seq}`,
            at: `2026-08-07T00:00:0${seq}.000Z`,
            kind: "text",
            authorRole: seq % 2 ? "user" : "agent",
            text: `m${seq}`,
          });
        }
        const rows = await port.listRecentMessages("t1", 3);
        expect(rows.map((r) => r.seq)).toEqual([3, 4, 5]);
      });
    });

    it("a card row round-trips cardSnapshot + toolName; absence stays absent (guuey#402)", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        const base = {
          threadId: "t1",
          userId: "g_contract",
          at: "2026-08-07T00:00:01.000Z",
          kind: "card" as const,
          authorRole: "agent" as const,
          cardSnapshot: { artifactId: "a1", turnId: "turn1", parts: [] },
        };
        await port.putMessage({ ...base, seq: 1, clientMessageId: "c1", toolName: "render" });
        await port.putMessage({ ...base, seq: 2, clientMessageId: "c2" });
        const rows = await port.listRecentMessages("t1", 5);
        expect(rows[0]?.toolName).toBe("render");
        expect(rows[0]?.cardSnapshot).toEqual(base.cardSnapshot);
        // A pre-#402 row must come back WITHOUT the key materialized.
        expect(rows[1] && "toolName" in rows[1]).toBe(false);
      });
    });

    it("findByClientMessageId resolves the idempotency key within its thread only", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        await port.createThread(threadRow("t2"));
        await port.putMessage({
          threadId: "t1",
          seq: 1,
          userId: "g_contract",
          clientMessageId: "shared-key",
          at: "2026-08-07T00:00:01.000Z",
          kind: "text",
          authorRole: "user",
          text: "hello",
        });
        expect((await port.findByClientMessageId("t1", "shared-key"))?.seq).toBe(1);
        expect(await port.findByClientMessageId("t2", "shared-key")).toBeUndefined();
        expect(await port.findByClientMessageId("t1", "unknown")).toBeUndefined();
      });
    });

    it("snapshot upsert is full-replace and point-readable", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        expect(await port.getSnapshot("t1")).toBeUndefined();
        await port.putSnapshot({
          threadId: "t1",
          userId: "g_contract",
          threadMemory: [{ scope: "thread", key: "k", value: "v1" }],
          workingState: { step: 1 },
          updatedAt: "2026-08-07T00:00:01.000Z",
        });
        await port.putSnapshot({
          threadId: "t1",
          userId: "g_contract",
          threadMemory: [],
          updatedAt: "2026-08-07T00:00:02.000Z",
        });
        const snap = await port.getSnapshot("t1");
        expect(snap?.threadMemory).toEqual([]);
        expect(snap?.workingState).toBeUndefined();
      });
    });

    it("carried thread memory round-trips unchanged beside the readable records", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        // Elements this runtime cannot read or does not own: an unknown scope,
        // a record with no value, a readable record of another scope.
        const carried: JsonValue[] = [
          { scope: "team", key: "plan", value: { tier: "pro" } },
          { scope: "thread", key: "orphan" },
          { scope: "user", key: "name", value: "Ada" },
        ];
        await port.putSnapshot({
          threadId: "t1",
          userId: "g_contract",
          threadMemory: [{ scope: "thread", key: "k", value: "v1" }],
          carriedThreadMemory: carried,
          updatedAt: "2026-08-07T00:00:03.000Z",
        });
        const snap = await port.getSnapshot("t1");
        expect(snap?.threadMemory).toEqual([{ scope: "thread", key: "k", value: "v1" }]);
        expect(JSON.stringify(snap?.carriedThreadMemory)).toBe(JSON.stringify(carried));
      });
    });
  });
}

const TITLE_AT = "2026-08-07T00:01:00.000Z";
const OWNER = "g_contract";

function claim(checkpoint: number, at: string = TITLE_AT): TitleWrite {
  return { kind: "claim", checkpoint, at };
}

function record(checkpoint: number, title: string, extra: { sourceSeq?: number; language?: string; at?: string } = {}): TitleWrite {
  return {
    kind: "record",
    checkpoint,
    title,
    sourceSeq: extra.sourceSeq ?? checkpoint,
    ...(extra.language !== undefined ? { language: extra.language } : {}),
    at: extra.at ?? TITLE_AT,
  };
}

function setTitle(title: string | null, userId: string = OWNER, at: string = TITLE_AT): TitleWrite {
  return { kind: "set", userId, title, at };
}

/** The port's `writeTitle`, required: a binding that claims `canTitle` must carry it. */
function titleWriter(port: ThreadPersistencePort): NonNullable<ThreadPersistencePort["writeTitle"]> {
  const write = port.writeTitle;
  if (write === undefined) throw new Error("a canTitle binding has no writeTitle");
  return (threadId, w) => write.call(port, threadId, w);
}

/** The title contract (guuey#2612): every case of the store's title writes. */
function describeTitleContract(make: () => Promise<ThreadPersistenceHarness>): void {
  describe("thread titles (writeTitle)", () => {
    it("a claim sets titleCheckedSeq to its checkpoint and spends one attempt; a claim at a lower or equal checkpoint refuses; the next checkpoint is written", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        expect(await write("t1", claim(8))).toBe("written");
        let t = await port.getThread("t1");
        expect(t?.titleCheckedSeq).toBe(8);
        expect(t?.titleAttempts).toBe(1);
        expect(t?.updatedAt).toBe(TITLE_AT);
        expect(await write("t1", claim(8))).toBe("refused");
        expect(await write("t1", claim(2))).toBe("refused");
        expect(await write("t1", claim(20))).toBe("written");
        t = await port.getThread("t1");
        expect(t?.titleCheckedSeq).toBe(20);
        expect(t?.titleAttempts).toBe(2);
      });
    });

    it("the claim race: two concurrent claims at one checkpoint give exactly one written and one refused, and titleAttempts rises by exactly 1", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        const outcomes = await Promise.all([write("t1", claim(2)), write("t1", claim(2))]);
        expect([...outcomes].sort()).toEqual(["refused", "written"]);
        const t = await port.getThread("t1");
        expect(t?.titleAttempts).toBe(1);
        expect(t?.titleCheckedSeq).toBe(2);
      });
    });

    it("a keep (or any failed call) writes nothing after the claim: the title stays the default", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        expect(await write("t1", claim(2))).toBe("written");
        const t = await port.getThread("t1");
        expect(t?.title).toBe(DEFAULT_THREAD_TITLE);
        expect(t?.titleSource).toBeUndefined();
        expect(t?.titleGenerations).toBeUndefined();
        expect(t?.generatedTitle).toBeUndefined();
      });
    });

    it("the attempt cap holds when every call fails: claims stop at the cap however many checkpoints pass", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        for (let i = 1; i <= TITLE_MAX_ATTEMPTS; i++) expect(await write("t1", claim(i * 10))).toBe("written");
        expect(await write("t1", claim(1000))).toBe("refused");
        expect((await port.getThread("t1"))?.titleAttempts).toBe(TITLE_MAX_ATTEMPTS);
      });
    });

    it("a record lands on its claim: title, generatedTitle, source, seq, language, timestamps, one generation; lastMessageAt untouched", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        await port.incrementSeq("t1", "hello", "2026-08-07T00:00:01.000Z");
        const before = await port.getThread("t1");
        expect(await write("t1", claim(2))).toBe("written");
        expect(await write("t1", record(2, "여행 계획", { sourceSeq: 2, language: "ko" }))).toBe("written");
        const t = await port.getThread("t1");
        expect(t?.title).toBe("여행 계획");
        expect(t?.generatedTitle).toBe("여행 계획");
        expect(t?.titleSource).toBe("generated");
        expect(t?.titleUpdatedAt).toBe(TITLE_AT);
        expect(t?.updatedAt).toBe(TITLE_AT);
        expect(t?.titleSourceSeq).toBe(2);
        expect(t?.titleLanguage).toBe("ko");
        expect(t?.titleGenerations).toBe(1);
        expect(t?.lastMessageAt).toBe(before?.lastMessageAt);
        expect(t?.lastSeq).toBe(before?.lastSeq);
        expect(t?.lastMessagePreview).toBe("hello");
      });
    });

    it("a record without a language leaves the stored titleLanguage as it was", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        await write("t1", claim(2));
        await write("t1", record(2, "First", { language: "ko" }));
        await write("t1", claim(8));
        expect(await write("t1", record(8, "Second"))).toBe("written");
        const t = await port.getThread("t1");
        expect(t?.title).toBe("Second");
        expect(t?.titleLanguage).toBe("ko");
        expect(t?.titleGenerations).toBe(2);
      });
    });

    it("a record consumes its claim: a second record at the same claimed checkpoint refuses and spends no generation (a retried write never counts twice)", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        expect(await write("t1", claim(8))).toBe("written");
        expect(await write("t1", record(8, "First"))).toBe("written");
        expect(await write("t1", record(8, "Again"))).toBe("refused");
        let t = await port.getThread("t1");
        expect(t?.title).toBe("First");
        expect(t?.titleGenerations).toBe(1);
        expect(t?.titleRecordedSeq).toBe(8);
        // The next claim is a fresh one to record against.
        expect(await write("t1", claim(20))).toBe("written");
        expect(await write("t1", record(20, "Second"))).toBe("written");
        t = await port.getThread("t1");
        expect(t?.title).toBe("Second");
        expect(t?.titleGenerations).toBe(2);
        expect(t?.titleRecordedSeq).toBe(20);
      });
    });

    it("the generation cap holds: after the cap no claim is written", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        for (let i = 1; i <= TITLE_MAX_GENERATIONS; i++) {
          expect(await write("t1", claim(i * 10))).toBe("written");
          expect(await write("t1", record(i * 10, `Title ${i}`))).toBe("written");
        }
        expect(await write("t1", claim(1000))).toBe("refused");
        const t = await port.getThread("t1");
        expect(t?.titleGenerations).toBe(TITLE_MAX_GENERATIONS);
        expect(t?.titleAttempts).toBe(TITLE_MAX_GENERATIONS);
        expect(t?.title).toBe(`Title ${TITLE_MAX_GENERATIONS}`);
      });
    });

    it("a record whose checkpoint is no longer the stored claim refuses (a later claim took it)", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        await write("t1", claim(2));
        await write("t1", claim(8));
        expect(await write("t1", record(2, "Slow job"))).toBe("refused");
        expect((await port.getThread("t1"))?.title).toBe(DEFAULT_THREAD_TITLE);
        expect(await write("t1", record(8, "Current job"))).toBe("written");
      });
    });

    it("a record with no claim at all refuses", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        expect(await write("t1", record(2, "Unclaimed"))).toBe("refused");
        expect((await port.getThread("t1"))?.titleGenerations).toBeUndefined();
      });
    });

    it("a set title beats a generation in flight: the record refuses, and later claims refuse while it is pinned", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        expect(await write("t1", claim(2))).toBe("written");
        expect(await write("t1", setTitle("Pinned by me"))).toBe("written");
        expect(await write("t1", record(2, "Generated"))).toBe("refused");
        expect(await write("t1", claim(8))).toBe("refused");
        const t = await port.getThread("t1");
        expect(t?.title).toBe("Pinned by me");
        expect(t?.titleSource).toBe("set");
        expect(t?.titleUpdatedAt).toBe(TITLE_AT);
      });
    });

    it("a set is owner-only: another userId is refused and nothing changes", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        const before = await port.getThread("t1");
        expect(await write("t1", setTitle("Squat", "g_someone_else"))).toBe("refused");
        expect(await write("t1", setTitle(null, "g_someone_else"))).toBe("refused");
        expect(await port.getThread("t1")).toEqual(before);
      });
    });

    it("an unpin restores the last generated title and keeps both lifetime counts", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        await write("t1", claim(2));
        await write("t1", record(2, "Generated one"));
        expect(await write("t1", setTitle("Mine"))).toBe("written");
        expect(await write("t1", setTitle(null, OWNER, "2026-08-07T00:02:00.000Z"))).toBe("written");
        const t = await port.getThread("t1");
        expect(t?.title).toBe("Generated one");
        expect(t?.titleSource).toBe("generated");
        expect(t?.titleUpdatedAt).toBe("2026-08-07T00:02:00.000Z");
        expect(t?.titleAttempts).toBe(1);
        expect(t?.titleGenerations).toBe(1);
        expect(t?.titleCheckedSeq).toBe(2);
      });
    });

    it("an unpin with no generated title resets to the default, clears the checkpoint, and the next generation is accepted", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        await write("t1", claim(2));
        await write("t1", setTitle("Mine"));
        expect(await write("t1", setTitle(null))).toBe("written");
        let t = await port.getThread("t1");
        expect(t?.title).toBe(DEFAULT_THREAD_TITLE);
        expect(t?.titleSource).toBe("default");
        expect(t?.titleCheckedSeq).toBeUndefined();
        expect(t?.titleAttempts).toBe(1);
        expect(await write("t1", claim(2))).toBe("written");
        expect(await write("t1", record(2, "Now generated"))).toBe("written");
        t = await port.getThread("t1");
        expect(t?.title).toBe("Now generated");
        expect(t?.titleSource).toBe("generated");
        expect(t?.titleAttempts).toBe(2);
      });
    });

    it("an unpin that clears the checkpoint makes an in-flight record refuse", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        await write("t1", claim(2));
        await write("t1", setTitle("Mine"));
        await write("t1", setTitle(null));
        expect(await write("t1", record(2, "Late job"))).toBe("refused");
        expect((await port.getThread("t1"))?.title).toBe(DEFAULT_THREAD_TITLE);
      });
    });

    it("an unpin reset reopens a checkpoint, never a second generation from it: claim(8), unpin, claim(8) again, and the first record at 8 to land is the one; the other refuses", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        expect(await write("t1", claim(8))).toBe("written");
        expect(await write("t1", setTitle(null))).toBe("written");
        expect(await write("t1", claim(8))).toBe("written");
        // A record names its checkpoint, not its claimant: the first claimant's
        // late record lands on the second claim, and consumes it.
        expect(await write("t1", record(8, "First claimant, late"))).toBe("written");
        expect(await write("t1", record(8, "Second claimant"))).toBe("refused");
        const t = await port.getThread("t1");
        expect(t?.title).toBe("First claimant, late");
        expect(t?.titleAttempts).toBe(2);
        expect(t?.titleGenerations).toBe(1);
      });
    });

    it("a sealed thread is never titled: a sealed interval or a malformed seal list refuses the claim; an empty list does not", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread({ ...threadRow("sealed"), sealIntervals: [{ fromSeq: 1 }] });
        await port.createThread({ ...threadRow("malformed"), sealIntervals: [{ fromSeq: 0 }] });
        await port.createThread({ ...threadRow("empty"), sealIntervals: [] });
        expect(await write("sealed", claim(2))).toBe("refused");
        expect(await write("malformed", claim(2))).toBe("refused");
        expect(await write("empty", claim(2))).toBe("written");
        expect((await port.getThread("sealed"))?.titleAttempts).toBeUndefined();
      });
    });

    it("an erasing thread is never titled", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread({ ...threadRow("t1"), erasingAt: "2026-08-07T00:00:30.000Z" });
        expect(await write("t1", claim(2))).toBe("refused");
        expect((await port.getThread("t1"))?.titleAttempts).toBeUndefined();
      });
    });

    it("an erasing thread takes no set and no unpin: the owner is refused (the refusal of a missing thread) and nothing changes", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        const ERASING_AT = "2026-08-07T00:00:30.000Z";
        await port.createThread({ ...threadRow("plain"), erasingAt: ERASING_AT });
        await port.createThread({
          ...threadRow("generated"),
          erasingAt: ERASING_AT,
          title: "Generated one",
          titleSource: "set",
          generatedTitle: "Generated one",
        });
        const plainBefore = await port.getThread("plain");
        const generatedBefore = await port.getThread("generated");
        expect(await write("plain", setTitle("Pinned"))).toBe("refused");
        expect(await write("plain", setTitle(null))).toBe("refused");
        expect(await write("generated", setTitle(null))).toBe("refused");
        expect(await port.getThread("plain")).toEqual(plainBefore);
        expect(await port.getThread("generated")).toEqual(generatedBefore);
      });
    });

    it("a closed thread may be titled: the closing turn may be its first", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread({
          ...threadRow("t1"),
          closedCode: "app:CHAT_FULL",
          closedMessage: "This chat is full.",
          closedAt: "2026-08-07T00:00:05.000Z",
        });
        expect(await write("t1", claim(2))).toBe("written");
        expect(await write("t1", record(2, "Last words"))).toBe("written");
        expect((await port.getThread("t1"))?.title).toBe("Last words");
      });
    });

    it("every kind of write refuses on a missing thread", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        expect(await write("t-missing", claim(2))).toBe("refused");
        expect(await write("t-missing", record(2, "x"))).toBe("refused");
        expect(await write("t-missing", setTitle("x"))).toBe("refused");
        expect(await write("t-missing", setTitle(null))).toBe("refused");
        expect(await port.getThread("t-missing")).toBeUndefined();
      });
    });

    it("no title write moves lastMessageAt (the sort key of every list index)", async () => {
      await withHarness(make, async (port) => {
        const write = titleWriter(port);
        await port.createThread(threadRow("t1"));
        const sortKey = (await port.getThread("t1"))?.lastMessageAt;
        await write("t1", claim(2, "2026-09-01T00:00:00.000Z"));
        await write("t1", record(2, "Generated", { at: "2026-09-01T00:00:01.000Z" }));
        await write("t1", setTitle("Mine", OWNER, "2026-09-01T00:00:02.000Z"));
        await write("t1", setTitle(null, OWNER, "2026-09-01T00:00:03.000Z"));
        expect((await port.getThread("t1"))?.lastMessageAt).toBe(sortKey);
      });
    });
  });
}

const EXEC_A = "exec-a";
const EXEC_B = "exec-b";

function textRow(threadId: string, seq: number, text: string = `m${seq}`): ThreadMessageRow {
  return {
    threadId,
    seq,
    userId: "g_contract",
    clientMessageId: `c${seq}`,
    at: `2026-08-07T00:00:0${seq % 10}.000Z`,
    kind: "text",
    authorRole: "user",
    text,
  };
}

function snapshotRow(threadId: string, step: number): ThreadSnapshotRow {
  return {
    threadId,
    userId: "g_contract",
    threadMemory: [],
    workingState: { step },
    updatedAt: `2026-08-07T00:00:0${step % 10}.000Z`,
  };
}

/** The port's `claimTurnOwner`, required: a binding that claims `canGuardTurnOwner` must carry it. */
function claimer(port: ThreadPersistencePort): (threadId: string, owner: TurnOwner) => ReturnType<NonNullable<ThreadPersistencePort["claimTurnOwner"]>> {
  const claimTurnOwner = port.claimTurnOwner;
  if (claimTurnOwner === undefined) throw new Error("a canGuardTurnOwner binding has no claimTurnOwner");
  return (threadId, owner) => claimTurnOwner.call(port, threadId, owner);
}

/** What one guarded sink did to the thread, so a refused write can be shown to have changed nothing. */
interface GuardedSink {
  name: string;
  write(port: ThreadPersistencePort, threadId: string, guard: TurnOwner | undefined): Promise<unknown>;
  /** A read of what the write changes, equal before and after a refused write. */
  observe(port: ThreadPersistencePort, threadId: string): Promise<unknown>;
}

const SINK_CLOSURE = { code: "app:CHAT_FULL", message: "This chat is full.", at: "2026-08-07T00:00:05.000Z" };

function guardedSinks(options: ThreadPersistenceContractOptions): GuardedSink[] {
  const sinks: GuardedSink[] = [
    {
      name: "incrementSeq",
      write: (port, threadId, guard) => port.incrementSeq(threadId, "guarded", "2026-08-07T00:00:03.000Z", guard),
      observe: async (port, threadId) => {
        const t = await port.getThread(threadId);
        return [t?.lastSeq, t?.lastMessagePreview];
      },
    },
    {
      name: "putMessage",
      write: (port, threadId, guard) => port.putMessage(textRow(threadId, 7, "guarded"), guard),
      observe: async (port, threadId) => (await port.listRecentMessages(threadId, 10)).map((m) => m.seq),
    },
    {
      name: "putSnapshot",
      write: (port, threadId, guard) => port.putSnapshot(snapshotRow(threadId, 9), guard),
      observe: async (port, threadId) => (await port.getSnapshot(threadId))?.workingState,
    },
  ];
  if (options.canClose === true) {
    sinks.push({
      name: "closeThread",
      write: (port, threadId, guard) => {
        const close = port.closeThread;
        if (close === undefined) throw new Error("canClose binding has no closeThread");
        return close.call(port, threadId, SINK_CLOSURE, guard);
      },
      observe: async (port, threadId) => {
        const t = await port.getThread(threadId);
        return t === undefined ? undefined : threadClosure(t);
      },
    });
  }
  if (options.canTitle === true) {
    sinks.push({
      name: "writeTitle",
      write: (port, threadId, guard) => {
        const write = port.writeTitle;
        if (write === undefined) throw new Error("a canTitle binding has no writeTitle");
        return write.call(port, threadId, setTitle("Guarded"), guard);
      },
      observe: async (port, threadId) => {
        const t = await port.getThread(threadId);
        return [t?.title, t?.titleSource];
      },
    });
  }
  return sinks;
}

/** The port's `evictTurnOwner`, required: a binding that claims `canEvictTurnOwner` must carry it. */
function evicter(port: ThreadPersistencePort): (threadId: string, seen: TurnOwner) => ReturnType<NonNullable<ThreadPersistencePort["evictTurnOwner"]>> {
  const evictTurnOwner = port.evictTurnOwner;
  if (evictTurnOwner === undefined) throw new Error("a canEvictTurnOwner binding has no evictTurnOwner");
  return (threadId, seen) => evictTurnOwner.call(port, threadId, seen);
}

/** The evict contract: an operator's reset of a stuck owner, which keeps the fence. */
function describeTurnOwnerEvictContract(
  make: () => Promise<ThreadPersistenceHarness>,
  options: ThreadPersistenceContractOptions,
): void {
  const A2: TurnOwner = { executionId: EXEC_A, fenceSeq: 2 };
  const B1: TurnOwner = { executionId: EXEC_B, fenceSeq: 1 };
  const B2: TurnOwner = { executionId: EXEC_B, fenceSeq: 2 };
  const B3: TurnOwner = { executionId: EXEC_B, fenceSeq: 3 };
  const MARKER: TurnOwner = { executionId: TURN_OWNER_EVICTED_EXECUTION_ID, fenceSeq: 2 };

  describe("turn owner evict (evictTurnOwner)", () => {
    it("carries evictTurnOwner", async () => {
      await withHarness(make, async (port) => {
        expect(port.evictTurnOwner).toBeTypeOf("function");
      });
    });

    it("a superseded claim carries the fence the thread stores (7), never the claimant's, and no execution id", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        expect(await claimer(port)("t1", { executionId: EXEC_A, fenceSeq: 7 })).toEqual({ kind: "claimed" });
        const refused = await claimer(port)("t1", { executionId: EXEC_B, fenceSeq: 3 });
        expect(refused).toEqual({ kind: "superseded", storedFenceSeq: 7 });
        expect(Object.keys(refused).sort()).toEqual(["kind", "storedFenceSeq"]);
      });
    });

    it("row 1: the evicted holder's guarded writes are refused, and its claim replay is superseded", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        expect(await claimer(port)("t1", A2)).toEqual({ kind: "claimed" });
        expect(await evicter(port)("t1", A2)).toBe("evicted");
        for (const sink of guardedSinks(options)) {
          const before = await sink.observe(port, "t1");
          await expect(sink.write(port, "t1", A2)).rejects.toBeInstanceOf(TurnOwnerSupersededError);
          expect(await sink.observe(port, "t1")).toEqual(before);
        }
        expect(await claimer(port)("t1", A2)).toEqual({ kind: "superseded", storedFenceSeq: 2 });
      });
    });

    it("row 2: a stale fence stays superseded after the evict", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        await claimer(port)("t1", A2);
        expect(await evicter(port)("t1", A2)).toBe("evicted");
        expect(await claimer(port)("t1", B1)).toEqual({ kind: "superseded", storedFenceSeq: 2 });
      });
    });

    it("row 3: the fence is kept: the next higher fence claims, and the same fence under another id is superseded", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        await claimer(port)("t1", A2);
        expect(await evicter(port)("t1", A2)).toBe("evicted");
        expect(await claimer(port)("t1", B2)).toEqual({ kind: "superseded", storedFenceSeq: 2 });
        expect(await claimer(port)("t1", B3)).toEqual({ kind: "claimed" });
        await port.putMessage(textRow("t1", 1), B3);
        expect((await port.listRecentMessages("t1", 10)).map((m) => m.seq)).toEqual([1]);
      });
    });

    it("row 4: the marker is never a usable owner: the store refuses to claim, guard or evict as it", async () => {
      await withHarness(make, async (port) => {
        const store = new ThreadStore(port);
        await port.createThread(threadRow("t1"));
        await expect(store.claimTurnOwner("t1", MARKER)).rejects.toBeInstanceOf(TypeError);
        expect(() => store.forTurnOwner(MARKER)).toThrow(TypeError);
        await expect(store.evictTurnOwner("t1", MARKER)).rejects.toBeInstanceOf(TypeError);
      });
    });

    it("row 5: an unguarded write after the evict is today's write", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        await claimer(port)("t1", A2);
        await evicter(port)("t1", A2);
        expect(await port.incrementSeq("t1", "plain", "2026-08-07T00:00:04.000Z")).toBe(1);
        await port.putMessage(textRow("t1", 1));
        expect((await port.listRecentMessages("t1", 10)).map((m) => m.seq)).toEqual([1]);
      });
    });

    it("row 6: only the exact pair seen is evicted (a second evict, another pair, no owner: moved); a missing thread is gone", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        expect(await evicter(port)("t1", A2)).toBe("moved");
        await claimer(port)("t1", A2);
        expect(await evicter(port)("t1", B2)).toBe("moved");
        expect(await evicter(port)("t1", { executionId: EXEC_A, fenceSeq: 1 })).toBe("moved");
        expect(await evicter(port)("t1", A2)).toBe("evicted");
        expect(await evicter(port)("t1", A2)).toBe("moved");
        expect(await evicter(port)("t-missing", A2)).toBe("gone");
      });
    });

    if (options.canClose === true) {
      it("row 6b: a closed thread is gone, and its owner is not touched", async () => {
        await withHarness(make, async (port) => {
          const close = port.closeThread;
          if (close === undefined) throw new Error("canClose binding has no closeThread");
          await port.createThread(threadRow("t1"));
          await claimer(port)("t1", A2);
          await close.call(port, "t1", SINK_CLOSURE);
          expect(await evicter(port)("t1", A2)).toBe("gone");
        });
      });
    }
  });
}

/** The turn-owner contract: who may write a thread's rows, and what a stale writer gets. */
function describeTurnOwnerContract(
  make: () => Promise<ThreadPersistenceHarness>,
  options: ThreadPersistenceContractOptions,
): void {
  const A1: TurnOwner = { executionId: EXEC_A, fenceSeq: 1 };
  const B2: TurnOwner = { executionId: EXEC_B, fenceSeq: 2 };
  const B1: TurnOwner = { executionId: EXEC_B, fenceSeq: 1 };

  describe("turn owner (claimTurnOwner + guarded writes)", () => {
    it("declares turnOwnerGuards and carries claimTurnOwner", async () => {
      await withHarness(make, async (port) => {
        expect(port.turnOwnerGuards).toBe(true);
        expect(port.claimTurnOwner).toBeTypeOf("function");
      });
    });

    it("claim: an unowned thread is claimed; a lower stored fence is claimed over", async () => {
      await withHarness(make, async (port) => {
        const claimOwner = claimer(port);
        await port.createThread(threadRow("t1"));
        expect(await claimOwner("t1", A1)).toEqual({ kind: "claimed" });
        expect(await claimOwner("t1", B2)).toEqual({ kind: "claimed" });
        // B2 now owns it: A1's guard is refused, B2's lands.
        await expect(port.putMessage(textRow("t1", 1), A1)).rejects.toBeInstanceOf(TurnOwnerSupersededError);
        await port.putMessage(textRow("t1", 1), B2);
      });
    });

    it("claim: a greater stored fence supersedes, and nothing changes", async () => {
      await withHarness(make, async (port) => {
        const claimOwner = claimer(port);
        await port.createThread(threadRow("t1"));
        expect(await claimOwner("t1", B2)).toEqual({ kind: "claimed" });
        expect(await claimOwner("t1", A1)).toEqual({ kind: "superseded", storedFenceSeq: 2 });
        await port.putMessage(textRow("t1", 1), B2);
      });
    });

    it("claim: the same fence under another execution id supersedes, and nothing changes", async () => {
      await withHarness(make, async (port) => {
        const claimOwner = claimer(port);
        await port.createThread(threadRow("t1"));
        expect(await claimOwner("t1", A1)).toEqual({ kind: "claimed" });
        expect(await claimOwner("t1", B1)).toEqual({ kind: "superseded", storedFenceSeq: 1 });
        await expect(port.putMessage(textRow("t1", 1), B1)).rejects.toBeInstanceOf(TurnOwnerSupersededError);
        await port.putMessage(textRow("t1", 1), A1);
      });
    });

    it("claim: the exact stored pair is a replay, claimed again", async () => {
      await withHarness(make, async (port) => {
        const claimOwner = claimer(port);
        await port.createThread(threadRow("t1"));
        expect(await claimOwner("t1", A1)).toEqual({ kind: "claimed" });
        expect(await claimOwner("t1", A1)).toEqual({ kind: "claimed" });
        await port.putMessage(textRow("t1", 1), A1);
      });
    });

    it("claim: a missing thread is gone", async () => {
      await withHarness(make, async (port) => {
        expect(await claimer(port)("t-missing", A1)).toEqual({ kind: "gone" });
      });
    });

    if (options.canClose === true) {
      it("claim: a closed thread is gone, whatever its owner", async () => {
        await withHarness(make, async (port) => {
          const claimOwner = claimer(port);
          const close = port.closeThread;
          if (close === undefined) throw new Error("canClose binding has no closeThread");
          await port.createThread(threadRow("t1"));
          await port.createThread(threadRow("t2"));
          expect(await claimOwner("t2", A1)).toEqual({ kind: "claimed" });
          await close.call(port, "t1", SINK_CLOSURE);
          await close.call(port, "t2", SINK_CLOSURE);
          expect(await claimOwner("t1", A1)).toEqual({ kind: "gone" });
          expect(await claimOwner("t2", A1)).toEqual({ kind: "gone" });
          expect(await claimOwner("t2", B2)).toEqual({ kind: "gone" });
        });
      });

      it("a guarded incrementSeq on a closed thread rejects with ThreadClosedError, for the owner and a stale guard alike", async () => {
        await withHarness(make, async (port) => {
          const close = port.closeThread;
          if (close === undefined) throw new Error("canClose binding has no closeThread");
          await port.createThread(threadRow("t1"), A1);
          await close.call(port, "t1", SINK_CLOSURE);
          await expect(port.incrementSeq("t1", "x", "2026-08-07T00:00:06.000Z", A1)).rejects.toBeInstanceOf(ThreadClosedError);
          await expect(port.incrementSeq("t1", "x", "2026-08-07T00:00:06.000Z", B2)).rejects.toBeInstanceOf(ThreadClosedError);
        });
      });
    }

    it("born claimed: a thread created with an owner answers its own claim as a replay and refuses the same fence under another id", async () => {
      await withHarness(make, async (port) => {
        const claimOwner = claimer(port);
        await port.createThread(threadRow("t1"), A1);
        await port.putMessage(textRow("t1", 1), A1);
        await expect(port.putMessage(textRow("t1", 2), B1)).rejects.toBeInstanceOf(TurnOwnerSupersededError);
        expect(await claimOwner("t1", B1)).toEqual({ kind: "superseded", storedFenceSeq: 1 });
        expect(await claimOwner("t1", A1)).toEqual({ kind: "claimed" });
      });
    });

    it("no owner at create: the thread is unowned, so any first claim is claimed and a guard before it is refused", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"));
        await expect(port.putMessage(textRow("t1", 1), A1)).rejects.toBeInstanceOf(TurnOwnerSupersededError);
        expect(await claimer(port)("t1", { executionId: EXEC_B, fenceSeq: 0 })).toEqual({ kind: "claimed" });
      });
    });

    for (const sink of guardedSinks(options)) {
      it(`${sink.name}: a stale guard (lower fence) is refused with TurnOwnerSupersededError and changes nothing; the current owner's lands`, async () => {
        await withHarness(make, async (port) => {
          const claimOwner = claimer(port);
          await port.createThread(threadRow("t1"));
          expect(await claimOwner("t1", A1)).toEqual({ kind: "claimed" });
          expect(await claimOwner("t1", B2)).toEqual({ kind: "claimed" });
          const before = await sink.observe(port, "t1");
          await expect(sink.write(port, "t1", A1)).rejects.toBeInstanceOf(TurnOwnerSupersededError);
          expect(await sink.observe(port, "t1")).toEqual(before);
          await sink.write(port, "t1", B2);
          expect(await sink.observe(port, "t1")).not.toEqual(before);
        });
      });

      it(`${sink.name}: a guard with the owner's fence but another execution id is refused`, async () => {
        await withHarness(make, async (port) => {
          await port.createThread(threadRow("t1"), A1);
          const before = await sink.observe(port, "t1");
          await expect(sink.write(port, "t1", B1)).rejects.toBeInstanceOf(TurnOwnerSupersededError);
          await expect(sink.write(port, "t1", { executionId: EXEC_A, fenceSeq: 2 })).rejects.toBeInstanceOf(TurnOwnerSupersededError);
          expect(await sink.observe(port, "t1")).toEqual(before);
        });
      });

      it(`${sink.name}: an unguarded write on a claimed thread is today's write, never conditioned on the owner`, async () => {
        await withHarness(make, async (port) => {
          await port.createThread(threadRow("t1"));
          expect(await claimer(port)("t1", B2)).toEqual({ kind: "claimed" });
          const before = await sink.observe(port, "t1");
          await sink.write(port, "t1", undefined);
          expect(await sink.observe(port, "t1")).not.toEqual(before);
        });
      });
    }

    it("arm, claim, disarm: an unguarded turn writes on a thread another turn claimed; a late armed writer after a newer claim is refused", async () => {
      await withHarness(make, async (port) => {
        const claimOwner = claimer(port);
        await port.createThread(threadRow("t1"));
        // An armed turn claims and writes guarded.
        expect(await claimOwner("t1", A1)).toEqual({ kind: "claimed" });
        expect(await port.incrementSeq("t1", "a", "2026-08-07T00:00:01.000Z", A1)).toBe(1);
        await port.putMessage(textRow("t1", 1), A1);
        // Disarmed: the next turn carries no owner and writes exactly as today.
        expect(await port.incrementSeq("t1", "b", "2026-08-07T00:00:02.000Z")).toBe(2);
        await port.putMessage(textRow("t1", 2));
        await port.putSnapshot(snapshotRow("t1", 2));
        // Re-armed with a newer fence: the late writer from the first turn is refused.
        expect(await claimOwner("t1", B2)).toEqual({ kind: "claimed" });
        await expect(port.incrementSeq("t1", "late", "2026-08-07T00:00:03.000Z", A1)).rejects.toBeInstanceOf(TurnOwnerSupersededError);
        await expect(port.putMessage(textRow("t1", 3), A1)).rejects.toBeInstanceOf(TurnOwnerSupersededError);
        expect((await port.getThread("t1"))?.lastSeq).toBe(2);
        expect((await port.listRecentMessages("t1", 10)).map((m) => m.seq)).toEqual([1, 2]);
      });
    });

    it("no write clears the owner: after every unguarded write the owner's guard still lands and another id's is refused", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"), A1);
        await port.incrementSeq("t1", "u", "2026-08-07T00:00:01.000Z");
        await port.putMessage(textRow("t1", 1));
        await port.putSnapshot(snapshotRow("t1", 1));
        const write = port.writeTitle;
        if (options.canTitle === true && write !== undefined) {
          expect(await write.call(port, "t1", setTitle("Mine"))).toBe("written");
        }
        const close = port.closeThread;
        if (options.canClose === true && close !== undefined) {
          expect(await close.call(port, "t1", SINK_CLOSURE)).toBe("closed");
        }
        // putMessage carries no closure condition, so it reads the owner even on a closed thread.
        await port.putMessage(textRow("t1", 2), A1);
        await expect(port.putMessage(textRow("t1", 3), B1)).rejects.toBeInstanceOf(TurnOwnerSupersededError);
      });
    });

    it("no write clears the owner: after every guarded write by the owner, another id's guard is still refused", async () => {
      await withHarness(make, async (port) => {
        await port.createThread(threadRow("t1"), A1);
        await port.incrementSeq("t1", "g", "2026-08-07T00:00:01.000Z", A1);
        await port.putMessage(textRow("t1", 1), A1);
        await port.putSnapshot(snapshotRow("t1", 1), A1);
        const write = port.writeTitle;
        if (options.canTitle === true && write !== undefined) {
          expect(await write.call(port, "t1", setTitle("Mine"), A1)).toBe("written");
        }
        const close = port.closeThread;
        if (options.canClose === true && close !== undefined) {
          expect(await close.call(port, "t1", SINK_CLOSURE, A1)).toBe("closed");
        }
        await expect(port.putMessage(textRow("t1", 2), B1)).rejects.toBeInstanceOf(TurnOwnerSupersededError);
        await port.putMessage(textRow("t1", 2), A1);
      });
    });

    it("a guarded putMessage or putSnapshot on a missing thread is refused: there is no owner to match", async () => {
      await withHarness(make, async (port) => {
        await expect(port.putMessage(textRow("t-missing", 1), A1)).rejects.toBeInstanceOf(TurnOwnerSupersededError);
        await expect(port.putSnapshot(snapshotRow("t-missing", 1), A1)).rejects.toBeInstanceOf(TurnOwnerSupersededError);
        expect(await port.listRecentMessages("t-missing", 10)).toEqual([]);
        expect(await port.getSnapshot("t-missing")).toBeUndefined();
      });
    });

    it("ThreadStore.forTurnOwner: a thread it mints is born claimed; its writes land; after a newer claim they are refused", async () => {
      await withHarness(make, async (port) => {
        const store = new ThreadStore(port);
        const mine = store.forTurnOwner(A1);
        const threadId = await mine.ensureThread({ userId: "g_contract", appId: "app_contract", region: "test-region" });
        await mine.appendMessage({ threadId, userId: "g_contract", clientMessageId: "c1", role: "user", content: "hi", text: "hi" });
        expect(await store.claimTurnOwner(threadId, B1)).toEqual({ kind: "superseded", storedFenceSeq: 1 });
        expect(await store.claimTurnOwner(threadId, B2)).toEqual({ kind: "claimed" });
        await expect(
          mine.appendMessage({ threadId, userId: "g_contract", clientMessageId: "c2", role: "user", content: "late", text: "late" }),
        ).rejects.toBeInstanceOf(TurnOwnerSupersededError);
        await store.forTurnOwner(B2).appendMessage({ threadId, userId: "g_contract", clientMessageId: "c3", role: "user", content: "now", text: "now" });
        expect((await port.listRecentMessages(threadId, 10)).map((m) => m.text)).toEqual(["hi", "now"]);
      });
    });
  });
}

/**
 * The error {@link withItemSizeLimit} rejects an oversized row with: the shape
 * DynamoDB answers a too-large `PutItem` with.
 */
export class ItemSizeExceededError extends Error {
  override readonly name = "ValidationException";

  constructor(readonly bytes: number) {
    super("Item size has exceeded the maximum allowed size");
  }
}

/**
 * The error {@link withItemSizeLimit} rejects a row carrying a number DynamoDB
 * cannot hold with: like the DocumentClient's own, its message names the number.
 */
export class UnstorableNumberError extends Error {
  constructor(readonly value: number) {
    super(`Number ${String(value)} cannot be stored as written`);
  }
}

function firstUnfitNumber(value: unknown): number | undefined {
  if (typeof value === "number") return dynamoNumberFits(value) ? undefined : value;
  if (value === null || typeof value !== "object") return undefined;
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    const found = firstUnfitNumber(child);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Wrap a port so it behaves like a DynamoDB-backed binding on what a row may
 * hold (guuey#1794): it declares the DynamoDB row budget, and its
 * `putMessage` (and, guuey#2120, its `putSnapshot`) rejects a row over DynamoDB's 400 KB item limit (measured by
 * `dynamoItemBytes`) with {@link ItemSizeExceededError}, and a row carrying a
 * number DynamoDB cannot hold with {@link UnstorableNumberError}, instead of
 * storing it. Run a `ThreadStore` over it to test what happens at those
 * limits without a real table.
 */
export function withItemSizeLimit(port: ThreadPersistencePort): ThreadPersistencePort {
  const claim = port.claimTurnOwner;
  const evict = port.evictTurnOwner;
  return {
    rowBudget: DYNAMODB_ROW_BUDGET,
    ...(port.turnOwnerGuards === true ? { turnOwnerGuards: true as const } : {}),
    ...(claim === undefined ? {} : { claimTurnOwner: (threadId: string, owner: TurnOwner) => claim.call(port, threadId, owner) }),
    ...(evict === undefined ? {} : { evictTurnOwner: (threadId: string, seen: TurnOwner) => evict.call(port, threadId, seen) }),
    getThread: (threadId) => port.getThread(threadId),
    createThread: (row, owner) => port.createThread(row, owner),
    incrementSeq: (threadId, preview, atIso, guard) => port.incrementSeq(threadId, preview, atIso, guard),
    ...closeThreadOf(port),
    ...writeTitleOf(port),
    async putMessage(row, guard) {
      const unfit = firstUnfitNumber(row);
      if (unfit !== undefined) throw new UnstorableNumberError(unfit);
      const bytes = dynamoItemBytes(row);
      if (bytes > DYNAMODB_ITEM_LIMIT_BYTES) throw new ItemSizeExceededError(bytes);
      await port.putMessage(row, guard);
    },
    listRecentMessages: (threadId, limit) => port.listRecentMessages(threadId, limit),
    findByClientMessageId: (threadId, clientMessageId) => port.findByClientMessageId(threadId, clientMessageId),
    getSnapshot: (threadId) => port.getSnapshot(threadId),
    // guuey#2120: the snapshot row is an item of the same store, refused the same way.
    async putSnapshot(row, guard) {
      const unfit = firstUnfitNumber(row);
      if (unfit !== undefined) throw new UnstorableNumberError(unfit);
      const bytes = dynamoItemBytes(row);
      if (bytes > DYNAMODB_ITEM_LIMIT_BYTES) throw new ItemSizeExceededError(bytes);
      await port.putSnapshot(row, guard);
    },
  };
}

/** `port`'s `closeThread`, forwarded, or nothing when it has none. */
function closeThreadOf(port: ThreadPersistencePort): Pick<ThreadPersistencePort, "closeThread"> {
  const close = port.closeThread;
  return close === undefined ? {} : { closeThread: (threadId, closure, guard) => close.call(port, threadId, closure, guard) };
}

/** `port`'s `writeTitle`, forwarded, or nothing when it has none. */
function writeTitleOf(port: ThreadPersistencePort): Pick<ThreadPersistencePort, "writeTitle"> {
  const write = port.writeTitle;
  return write === undefined ? {} : { writeTitle: (threadId, w, guard) => write.call(port, threadId, w, guard) };
}
