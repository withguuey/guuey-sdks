/**
 * Turn-owner guards fail closed: a binding that cannot condition its writes
 * on the owner never takes a claim or a guarded write, so a guard is never
 * dropped into an unguarded write.
 */
import { describe, expect, it } from "vitest";
import { HttpThreadPersistence } from "./http.js";
import { InMemoryThreadPersistence } from "./in-memory.js";
import { ThreadStore } from "./store.js";
import { assertTurnOwner, TURN_OWNER_EVICTED_EXECUTION_ID, TurnOwnerGuardUnsupportedError } from "./turn-owner.js";
import * as threads from "./index.js";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ThreadMessageRow, ThreadPersistencePort, ThreadRow, TurnOwner } from "./rows.js";

const OWNER: TurnOwner = { executionId: "exec-a", fenceSeq: 1 };

const THREAD: ThreadRow = {
  id: "t1",
  userId: "u1",
  appId: "app_1",
  servingRegion: "test-region",
  title: "New thread",
  status: "active",
  pinned: false,
  lastSeq: 0,
  lastMessageAt: "2026-08-17T00:00:00.000Z",
  lastMessagePreview: "",
  threadMode: "single",
  createdAt: "2026-08-17T00:00:00.000Z",
  updatedAt: "2026-08-17T00:00:00.000Z",
};

const MESSAGE: ThreadMessageRow = {
  threadId: "t1",
  seq: 1,
  userId: "u1",
  clientMessageId: "c1",
  at: "2026-08-17T00:00:01.000Z",
  kind: "text",
  authorRole: "user",
  text: "hi",
};

/** A `fetch` that fails the test if anything reaches the wire. */
const noWire: typeof fetch = async () => {
  throw new Error("a refused guard must not reach the wire");
};

function http(): HttpThreadPersistence {
  return new HttpThreadPersistence({ baseUrl: "https://api.example.test", appId: "app_1", token: "tok", fetchImpl: noWire });
}

/** An in-memory port that forwards the writes but drops the guard argument and the capability, like a wrapper written before guards. */
function guardDroppingPort(): ThreadPersistencePort {
  const inner = new InMemoryThreadPersistence();
  return {
    getThread: (threadId) => inner.getThread(threadId),
    createThread: (row) => inner.createThread(row),
    incrementSeq: (threadId, preview, atIso) => inner.incrementSeq(threadId, preview, atIso),
    putMessage: (row) => inner.putMessage(row),
    listRecentMessages: (threadId, limit) => inner.listRecentMessages(threadId, limit),
    findByClientMessageId: (threadId, key) => inner.findByClientMessageId(threadId, key),
    getSnapshot: (threadId) => inner.getSnapshot(threadId),
    putSnapshot: (row) => inner.putSnapshot(row),
  };
}

describe("turn owner: fail closed on a binding that cannot guard", () => {
  it("HttpThreadPersistence: a claim, a born-claimed create and every guarded write throw before any request", async () => {
    const port = http();
    expect("turnOwnerGuards" in port).toBe(false);
    await expect(port.claimTurnOwner("t1", OWNER)).rejects.toBeInstanceOf(TurnOwnerGuardUnsupportedError);
    await expect(port.evictTurnOwner("t1", OWNER)).rejects.toBeInstanceOf(TurnOwnerGuardUnsupportedError);
    await expect(port.createThread(THREAD, OWNER)).rejects.toBeInstanceOf(TurnOwnerGuardUnsupportedError);
    await expect(port.incrementSeq("t1", "p", "2026-08-17T00:00:01.000Z", OWNER)).rejects.toBeInstanceOf(TurnOwnerGuardUnsupportedError);
    await expect(port.putMessage(MESSAGE, OWNER)).rejects.toBeInstanceOf(TurnOwnerGuardUnsupportedError);
    await expect(
      port.putSnapshot({ threadId: "t1", userId: "u1", threadMemory: [], updatedAt: "2026-08-17T00:00:01.000Z" }, OWNER),
    ).rejects.toBeInstanceOf(TurnOwnerGuardUnsupportedError);
  });

  it("ThreadStore over the HTTP binding refuses to claim, to evict or to make a guarded view", async () => {
    const store = new ThreadStore(http());
    await expect(store.claimTurnOwner("t1", OWNER)).rejects.toBeInstanceOf(TurnOwnerGuardUnsupportedError);
    await expect(store.evictTurnOwner("t1", OWNER)).rejects.toBeInstanceOf(TurnOwnerGuardUnsupportedError);
    expect(() => store.forTurnOwner(OWNER)).toThrow(TurnOwnerGuardUnsupportedError);
  });

  it("ThreadStore over a port without the capability refuses, so a wrapper that drops the guard never writes unguarded", async () => {
    const store = new ThreadStore(guardDroppingPort());
    await expect(store.claimTurnOwner("t1", OWNER)).rejects.toBeInstanceOf(TurnOwnerGuardUnsupportedError);
    await expect(store.evictTurnOwner("t1", OWNER)).rejects.toBeInstanceOf(TurnOwnerGuardUnsupportedError);
    expect(() => store.forTurnOwner(OWNER)).toThrow(TurnOwnerGuardUnsupportedError);
  });

  it("an owner a binding could not store faithfully is rejected before any write", async () => {
    const store = new ThreadStore(new InMemoryThreadPersistence());
    for (const bad of [
      { executionId: "", fenceSeq: 1 },
      { executionId: "e", fenceSeq: -1 },
      { executionId: "e", fenceSeq: 1.5 },
      { executionId: "e", fenceSeq: Number.NaN },
      { executionId: "e", fenceSeq: Number.MAX_SAFE_INTEGER + 1 },
      { executionId: TURN_OWNER_EVICTED_EXECUTION_ID, fenceSeq: 1 },
    ]) {
      expect(() => assertTurnOwner(bad)).toThrow(TypeError);
      expect(() => store.forTurnOwner(bad)).toThrow(TypeError);
      await expect(store.claimTurnOwner("t1", bad)).rejects.toThrow(TypeError);
      await expect(store.evictTurnOwner("t1", bad)).rejects.toThrow(TypeError);
    }
    expect(() => assertTurnOwner({ executionId: "e", fenceSeq: 0 })).not.toThrow();
  });

  it("a view of a view guards the underlying port with the newer pair only", async () => {
    const port = new InMemoryThreadPersistence();
    const store = new ThreadStore(port);
    await port.createThread(THREAD, OWNER);
    const newer: TurnOwner = { executionId: "exec-b", fenceSeq: 2 };
    expect(await store.claimTurnOwner("t1", newer)).toEqual({ kind: "claimed" });
    const view = store.forTurnOwner(OWNER).forTurnOwner(newer);
    const id = await view.ensureThread({ threadId: "t1", userId: "u1", appId: "app_1", region: "test-region" });
    expect(id).toBe("t1");
    await view.appendMessage({ threadId: "t1", userId: "u1", role: "user", content: "x", text: "x", clientMessageId: "c1" });
    expect((await port.listRecentMessages("t1", 5)).map((m) => m.seq)).toEqual([1]);
  });
});

describe("turn owner evict: the evicted marker", () => {
  it("is ONE exported spelling, the same value the package entry exports", () => {
    expect(threads.TURN_OWNER_EVICTED_EXECUTION_ID).toBe(TURN_OWNER_EVICTED_EXECUTION_ID);
    expect(TURN_OWNER_EVICTED_EXECUTION_ID).toBe("operator-evicted");
  });

  it("is spelled once in the package source: the evict and the refusal both import it (source pin)", () => {
    const dir = fileURLToPath(new URL(".", import.meta.url));
    const sources = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    const spelled = sources.filter((f) => readFileSync(join(dir, f), "utf8").includes(`"${TURN_OWNER_EVICTED_EXECUTION_ID}"`));
    expect(spelled).toEqual(["turn-owner.ts"]);
  });

  it("a guarded view over an evicting binding forwards the evict to the base port", async () => {
    const port = new InMemoryThreadPersistence();
    const store = new ThreadStore(port);
    await port.createThread(THREAD, OWNER);
    expect(await store.forTurnOwner(OWNER).evictTurnOwner("t1", OWNER)).toBe("evicted");
    expect(port.turnOwners.get("t1")).toEqual({ executionId: TURN_OWNER_EVICTED_EXECUTION_ID, fenceSeq: 1 });
  });
});
