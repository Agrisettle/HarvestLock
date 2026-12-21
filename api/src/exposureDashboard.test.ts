import { describe, expect, it } from "vitest";
import {
  computeExposureSummary,
  exportExposureCsv,
  filterExposureItems,
  type CommitmentExposureItem,
} from "./exposureDashboard.js";

const FIXTURES: CommitmentExposureItem[] = [
  {
    contractId: "C1",
    status: "Funded",
    amount: 10000,
    crop: "Maize",
    region: "Kaduna",
    cooperative: "Zaria Co-op",
    expectedVolumeKg: 5000,
    deliveredVolumeKg: 2500,
    deadlineIso: "2026-12-28T00:00:00Z",
  },
  {
    contractId: "C2",
    status: "Disputed",
    amount: 5000,
    crop: "Soybean",
    region: "Benue",
    cooperative: "Makurdi Co-op",
    expectedVolumeKg: 2000,
    deliveredVolumeKg: 1000,
    deadlineIso: "2026-12-25T00:00:00Z",
  },
  {
    contractId: "C3",
    status: "Settled",
    amount: 8000,
    crop: "Maize",
    region: "Kaduna",
    cooperative: "Zaria Co-op",
    expectedVolumeKg: 4000,
    deliveredVolumeKg: 4000,
    deadlineIso: "2026-11-15T00:00:00Z",
  },
];

describe("exposureDashboard (#554)", () => {
  it("computes exact fixture totals for locked, at-risk, due-this-month, volume, and concentration", () => {
    const now = new Date("2026-12-21T00:00:00Z");
    const summary = computeExposureSummary(FIXTURES, now);

    expect(summary.totalCapitalLocked).toBe(15000);
    expect(summary.capitalAtRisk).toBe(5000);
    expect(summary.dueThisMonth).toBe(15000);
    expect(summary.capitalByStatus).toEqual({
      Funded: 10000,
      Disputed: 5000,
      Settled: 8000,
    });
    expect(summary.deliveredVolumeKg).toBe(7500);
    expect(summary.expectedVolumeKg).toBe(11000);
    expect(summary.fulfillmentPct).toBe(68.18);
    expect(summary.concentrationByCrop[0]).toEqual({
      name: "Maize",
      amount: 18000,
      count: 2,
      sharePct: 78.26,
    });
  });

  it("filters commitments and exports RFC-4180 CSV", () => {
    const filtered = filterExposureItems(FIXTURES, { crop: "Maize", status: "Funded" });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.contractId).toBe("C1");

    const csv = exportExposureCsv(filtered);
    const lines = csv.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("contract_id,status,amount");
    expect(lines[1]).toContain("C1,Funded,10000,Maize,Kaduna,Zaria Co-op,5000,2500");
  });
});
