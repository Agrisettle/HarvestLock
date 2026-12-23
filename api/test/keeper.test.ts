import { describe, expect, it, vi } from "vitest";
import { runPermissionlessKeeper, type KeeperClient } from "../src/stellar/keeper.js";

describe("runPermissionlessKeeper (#545)", () => {
  it("never submits a transaction that simulation says would fail", async () => {
    const submit = vi.fn().mockResolvedValue({ txHash: "tx-1", feeStroops: 100 });
    const client: KeeperClient = {
      simulate: vi.fn(async (c) => {
        if (c.contractId === "fail-contract") {
          return { willSucceed: false, estimatedFeeStroops: 100, error: "NotExpired" };
        }
        return { willSucceed: true, estimatedFeeStroops: 100 };
      }),
      submit,
    };

    const report = await runPermissionlessKeeper({
      candidates: [
        { contractId: "fail-contract", method: "expire", dueAt: new Date("2026-12-20T00:00:00Z") },
        { contractId: "ok-contract", method: "sweep", dueAt: new Date("2026-12-20T00:00:00Z") },
      ],
      client,
      config: { maxTxPerDay: 10, maxFeeStroopsPerDay: 1000 },
      now: new Date("2026-12-21T00:00:00Z"),
    });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ contractId: "ok-contract" }));
    expect(report.submittedCount).toBe(1);
    expect(report.skippedSimulationFailedCount).toBe(1);
  });

  it("enforces daily fee budget and per-day tx cap", async () => {
    const submit = vi.fn().mockResolvedValue({ txHash: "tx-ok", feeStroops: 300 });
    const client: KeeperClient = {
      simulate: vi.fn().mockResolvedValue({ willSucceed: true, estimatedFeeStroops: 300 }),
      submit,
    };

    const report = await runPermissionlessKeeper({
      candidates: [
        { contractId: "c1", method: "expire", dueAt: new Date("2026-12-20T00:00:00Z") },
        { contractId: "c2", method: "sweep", dueAt: new Date("2026-12-20T00:00:00Z") },
      ],
      client,
      config: { maxTxPerDay: 5, maxFeeStroopsPerDay: 500 },
      now: new Date("2026-12-21T00:00:00Z"),
    });

    expect(report.submittedCount).toBe(1);
    expect(report.skippedBudgetExceededCount).toBe(1);
    expect(report.totalFeeStroops).toBe(300);
  });
});
