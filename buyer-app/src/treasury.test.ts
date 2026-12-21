import { describe, expect, it } from "vitest";
import { computeIdleCapitalCost } from "./treasury";

describe("treasury idle-capital cost (#557)", () => {
  it("matches hand-computed fixtures for locked days, idle cost, and escrow yield", () => {
    // 10,000 locked for 73 days (73/365 = 0.2) at 25% (2500 bps) => 10000 * 0.25 * 0.2 = 500
    // Yield at 10% (1000 bps) => 10000 * 0.10 * 0.2 = 200; net = 300
    const now = new Date("2026-03-15T00:00:00Z");
    const locked73DaysAgo = new Date(now.getTime() - 73 * 86_400_000).toISOString();

    const summary = computeIdleCapitalCost(
      [
        { contractId: "C1", amount: 10000, lockedAtIso: locked73DaysAgo, status: "Funded" },
        { contractId: "C2", amount: 5000, lockedAtIso: locked73DaysAgo, status: "Settled" },
      ],
      2500,
      1000,
      now,
    );

    expect(summary.totalLockedAmount).toBe(10000);
    expect(summary.totalIdleCost).toBe(500);
    expect(summary.totalPotentialYield).toBe(200);
    expect(summary.totalNetCost).toBe(300);
    expect(summary.items).toEqual([
      {
        contractId: "C1",
        amount: 10000,
        lockedDays: 73,
        idleCost: 500,
        potentialYield: 200,
        netCost: 300,
      },
    ]);
  });
});
