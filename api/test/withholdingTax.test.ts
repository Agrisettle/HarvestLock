import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { pool } from "../src/db/pool.js";
import {
  computeWithholdingSplit,
  formatWithholdingReportCsv,
  generateWithholdingReport,
  recordWithholdingPayment,
} from "../src/withholdingTax.js";

describe("withholding tax report (#618)", () => {
  beforeEach(async () => {
    await pool.query("TRUNCATE withholding_remittances");
  });

  afterAll(async () => {
    await pool.end();
  });

  it("computes exact withholding split and matches report totals to on-chain payments", async () => {
    const buyer = Keypair.random().publicKey();
    const coop = Keypair.random().publicKey();
    const member = Keypair.random().publicKey();

    const split1 = computeWithholdingSplit(10_000_000n, 500); // 5%
    expect(split1.withholdingAmount).toBe(500_000n);
    expect(split1.netAmount).toBe(9_500_000n);

    await recordWithholdingPayment({
      contractId: "C1",
      buyerAddress: buyer,
      cooperativeAddress: coop,
      paymentStage: "advance_1",
      grossAmount: 10_000_000n,
      withholdingBps: 500,
      remittanceReference: "WHT-2026-001",
      paidAt: "2026-10-01T10:00:00Z",
    });

    await recordWithholdingPayment({
      contractId: "C1",
      buyerAddress: buyer,
      cooperativeAddress: coop,
      memberAddress: member,
      paymentStage: "final_settlement",
      grossAmount: 25_000_000n,
      withholdingBps: 1000, // 10%
      remittanceReference: "WHT-2026-002",
      paidAt: "2026-10-15T12:00:00Z",
    });

    const report = await generateWithholdingReport({
      buyerAddress: buyer,
      from: "2026-10-01T00:00:00Z",
      to: "2026-10-31T23:59:59Z",
    });

    expect(report.summary.count).toBe(2);
    expect(report.summary.totalGross).toBe("35000000");
    expect(report.summary.totalWithholding).toBe("3000000");
    expect(report.summary.totalNet).toBe("32000000");

    const csv = formatWithholdingReportCsv(report);
    expect(csv).toContain("WHT-2026-001");
    expect(csv).toContain("WHT-2026-002");
    expect(csv).toContain("TOTAL");
    expect(csv).toContain("35000000");
  });
});
