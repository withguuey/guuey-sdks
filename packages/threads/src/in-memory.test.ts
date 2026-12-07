import { describe, expect, it } from "vitest";
import { runThreadPersistenceContractSuite, withItemSizeLimit } from "./testing/contract-suite.js";
import { InMemoryThreadPersistence } from "./in-memory.js";

runThreadPersistenceContractSuite("InMemoryThreadPersistence", async () => ({
  port: new InMemoryThreadPersistence(),
}), { canClose: true, canTitle: true, canGuardTurnOwner: true, canEvictTurnOwner: true });

// The size-limit wrapper forwards every optional capability, the turn-owner guards included.
runThreadPersistenceContractSuite("withItemSizeLimit(InMemoryThreadPersistence)", async () => ({
  port: withItemSizeLimit(new InMemoryThreadPersistence()),
}), { canClose: true, canTitle: true, canGuardTurnOwner: true, canEvictTurnOwner: true });

describe("InMemoryThreadPersistence.findByClientMessageId: the idempotency hit, never the row", () => {
  it("answers the four members every binding answers (the DynamoDB binding projects to them), nothing of the content", async () => {
    const port = new InMemoryThreadPersistence();
    await port.putMessage({
      threadId: "t1",
      seq: 1,
      userId: "u1",
      clientMessageId: "c1",
      at: "2026-12-07T00:00:00.000Z",
      kind: "text",
      authorRole: "user",
      text: "content a dedupe never reads",
    });
    expect(await port.findByClientMessageId("t1", "c1")).toEqual({
      threadId: "t1",
      clientMessageId: "c1",
      seq: 1,
      at: "2026-12-07T00:00:00.000Z",
    });
  });
});
