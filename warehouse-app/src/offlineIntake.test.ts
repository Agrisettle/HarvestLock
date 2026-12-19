import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { ApiError, type Lot } from "./api";
import {
  enqueueLotIntake,
  listPendingIntakes,
  syncPendingLots,
  newIdempotencyKey,
} from "./offlineIntake";

function lot(overrides: Partial<Lot> = {}): Lot {
  return {
    id: "LOT-TEST",
    lotId: "LOT-TEST",
    crop: "Maize",
    gradeIndex: 0,
    weightKg: 2500,
    moisturePct: 13.5,
    bagCount: 50,
    bagWeightsKg: Array.from({ length: 50 }, () => 50),
    warehouseAddress: null,
    contractId: null,
    boundContractId: null,
    photoHashes: [],
    photos: [],
    createdAt: "2026-12-19T00:00:00.000Z",
    ...overrides,
  };
}

async function clearQueue() {
  const items = await listPendingIntakes();
  const { removePendingIntake } = await import("./offlineIntake");
  for (const item of items) await removePendingIntake(item.idempotencyKey);
}

describe("offline lot intake queue (#533)", () => {
  beforeEach(async () => {
    await clearQueue();
  });

  it("queues intake of 50 bags fully offline, then syncs once to produce one lot", async () => {
    // Offline: sending rejects like fetch does when there is no network.
    const offlineSend = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    const payload = {
      idempotencyKey: newIdempotencyKey(),
      crop: "Maize",
      gradeIndex: 1,
      moisturePct: 13.5,
      bagWeightsKg: Array.from({ length: 50 }, () => 50),
    };
    await enqueueLotIntake(payload);
    expect(await listPendingIntakes()).toHaveLength(1);

    const offlineResult = await syncPendingLots(offlineSend);
    expect(offlineResult.offline).toBe(true);
    expect(offlineResult.synced).toHaveLength(0);
    expect(offlineResult.remaining).toBe(1);
    expect(offlineSend).toHaveBeenCalledTimes(1);
    expect(offlineSend.mock.calls[0]![0].bagWeightsKg).toHaveLength(50);

    // Online: one lot is created from the same queued payload.
    const created = lot({ id: "LOT-50BAGS", lotId: "LOT-50BAGS" });
    const onlineSend = vi.fn().mockResolvedValue(created);
    const onlineResult = await syncPendingLots(onlineSend);
    expect(onlineResult.synced).toEqual([created]);
    expect(onlineResult.remaining).toBe(0);
    expect(onlineSend).toHaveBeenCalledTimes(1);
    expect(onlineSend.mock.calls[0]![0]).toEqual(payload);
    expect(await listPendingIntakes()).toHaveLength(0);
  });

  it("reports a conflict and keeps it visible when the API rejects the sync", async () => {
    const payload = {
      idempotencyKey: newIdempotencyKey(),
      crop: "Rice",
      gradeIndex: 0,
      moisturePct: 12,
      batchWeightKg: 500,
      bagCount: 10,
    };
    await enqueueLotIntake(payload);
    const conflictSend = vi
      .fn()
      .mockRejectedValue(new ApiError("/lots", 409, "{}", "idempotencyKey was already used with a different payload"));
    const result = await syncPendingLots(conflictSend);
    expect(result.conflicts).toEqual([
      { idempotencyKey: payload.idempotencyKey, error: "idempotencyKey was already used with a different payload" },
    ]);
    const queued = await listPendingIntakes();
    expect(queued).toHaveLength(1);
    expect(queued[0]!.status).toBe("conflict");
  });

  it("keeps one queued record per idempotency key", async () => {
    const payload = {
      idempotencyKey: "fixed-key-12345",
      crop: "Maize",
      gradeIndex: 0,
      moisturePct: 12,
      batchWeightKg: 100,
      bagCount: 2,
    };
    await enqueueLotIntake(payload);
    await enqueueLotIntake(payload);
    expect(await listPendingIntakes()).toHaveLength(1);
  });
});
