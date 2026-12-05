import { runThreadPersistenceContractSuite, withItemSizeLimit } from "./testing/contract-suite.js";
import { InMemoryThreadPersistence } from "./in-memory.js";

runThreadPersistenceContractSuite("InMemoryThreadPersistence", async () => ({
  port: new InMemoryThreadPersistence(),
}), { canClose: true, canTitle: true, canGuardTurnOwner: true, canEvictTurnOwner: true });

// The size-limit wrapper forwards every optional capability, the turn-owner guards included.
runThreadPersistenceContractSuite("withItemSizeLimit(InMemoryThreadPersistence)", async () => ({
  port: withItemSizeLimit(new InMemoryThreadPersistence()),
}), { canClose: true, canTitle: true, canGuardTurnOwner: true, canEvictTurnOwner: true });
