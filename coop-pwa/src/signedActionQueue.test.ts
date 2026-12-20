import { describe, it, expect, beforeEach } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  enqueueSignedAction,
  listQueuedSignedActions,
  removeQueuedSignedAction,
  markSignedActionFailed,
  isStale,
  processSignedActionQueue,
  XDR_STALE_AFTER_MS,
  type QueuedSignedAction,
} from "./signedActionQueue";
import { OfflineError, isOfflineError } from "./offlineQueue";

beforeEach(() => {
  indexedDB = new IDBFactory();
});

describe("signedActionQueue", () => {
  it("enqueues a signed action and lists it back as queued", async () => {
    const id = await enqueueSignedAction("acceptTerms", "CCOOP1", "AAAA==");
    const queued = await listQueuedSignedActions();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ id, kind: "acceptTerms", contractId: "CCOOP1", signedXdr: "AAAA==", status: "queued" });
  });

  it("re-queuing the same (kind, contractId) replaces the XDR instead of adding a duplicate", async () => {
    const firstId = await enqueueSignedAction("flagDispute", "CCOOP1", "OLDXDR");
    const secondId = await enqueueSignedAction("flagDispute", "CCOOP1", "NEWXDR");
    expect(secondId).toBe(firstId);

    const queued = await listQueuedSignedActions();
    expect(queued).toHaveLength(1);
    expect(queued[0]!.signedXdr).toBe("NEWXDR");
  });

  it("isStale is false just under the 60s timeout and true just over it", () => {
    const builtAt = 1_000_000;
    expect(isStale({ builtAt }, builtAt + XDR_STALE_AFTER_MS - 1)).toBe(false);
    expect(isStale({ builtAt }, builtAt + XDR_STALE_AFTER_MS + 1)).toBe(true);
  });

  it("processSignedActionQueue expires a stale item instead of submitting it", async () => {
    const staleBuiltAt = Date.now() - XDR_STALE_AFTER_MS - 5_000;
    await enqueueSignedAction("signProposal", "CCOOP1", "STALEXDR", staleBuiltAt);

    const submitted: QueuedSignedAction[] = [];
    await processSignedActionQueue(async (action) => {
      submitted.push(action);
    }, isOfflineError);

    expect(submitted).toHaveLength(0); // never submitted
    const queued = await listQueuedSignedActions();
    expect(queued[0]!.status).toBe("expired");
  });

  it("processSignedActionQueue submits a fresh item and removes it on success", async () => {
    await enqueueSignedAction("recordAllocation", "CCOOP1", "FRESHXDR");

    const submitted: QueuedSignedAction[] = [];
    await processSignedActionQueue(async (action) => {
      submitted.push(action);
    }, isOfflineError);

    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.signedXdr).toBe("FRESHXDR");
    expect(await listQueuedSignedActions()).toHaveLength(0);
  });

  it("processSignedActionQueue leaves an item queued when submit fails with an offline error", async () => {
    await enqueueSignedAction("acceptTerms", "CCOOP1", "FRESHXDR");

    await processSignedActionQueue(async () => {
      throw new OfflineError("Failed to fetch");
    }, isOfflineError);

    const queued = await listQueuedSignedActions();
    expect(queued[0]!.status).toBe("queued");
  });

  it("processSignedActionQueue marks a non-offline rejection failed, visibly, rather than dropping it", async () => {
    await enqueueSignedAction("flagDispute", "CCOOP1", "FRESHXDR");

    await processSignedActionQueue(async () => {
      throw new Error("/tx/flag_dispute -> 409: already resolved");
    }, isOfflineError);

    const queued = await listQueuedSignedActions();
    expect(queued[0]!.status).toBe("failed");
    expect(queued[0]!.lastError).toContain("already resolved");
  });

  it("removeQueuedSignedAction and markSignedActionFailed affect only the targeted entry", async () => {
    const keepId = await enqueueSignedAction("acceptTerms", "CCOOP1", "XDR1");
    const dropId = await enqueueSignedAction("acceptTerms", "CCOOP2", "XDR2");

    await markSignedActionFailed(keepId, "boom");
    await removeQueuedSignedAction(dropId);

    const queued = await listQueuedSignedActions();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ id: keepId, status: "failed", lastError: "boom" });
  });
});
