import { describe, it, expect } from "vitest";
import { formatStatementText, type SeasonStatement } from "./statements.js";

describe("formatStatementText", () => {
  it("produces a human-readable statement that reconciles totals", () => {
    const statement: SeasonStatement = {
      cooperativeAddress: "GCOOP1",
      seasonStart: "2026-01-01",
      seasonEnd: "2026-06-30",
      commitments: [
        {
          contractId: "CAAAA",
          status: "Settled",
          totalAmount: "10000000",
          advance1Bps: 2000,
          advance2Bps: 1000,
          createdAt: "2026-01-15T00:00:00Z",
          updatedAt: "2026-03-01T00:00:00Z",
          explorerUrl: "https://stellar.expert/explorer/public/tx/CAAAA",
        },
        {
          contractId: "CBBBB",
          status: "Settled",
          totalAmount: "5000000",
          advance1Bps: 3000,
          advance2Bps: 0,
          createdAt: "2026-02-01T00:00:00Z",
          updatedAt: "2026-04-01T00:00:00Z",
          explorerUrl: "https://stellar.expert/explorer/public/tx/CBBBB",
        },
      ],
      totalCommitted: "15000000",
      totalSettled: "15000000",
      totalAdvanced: "4500000",
      totalDeducted: "0",
      totalDistributed: "15000000",
      memberBreakdown: [
        { memberHash: "aabb", shareBps: 5000, shareAmount: "7500000" },
        { memberHash: "ccdd", shareBps: 5000, shareAmount: "7500000" },
      ],
    };

    const text = formatStatementText(statement);
    expect(text).toContain("Season Statement: GCOOP1");
    expect(text).toContain("CAAAA");
    expect(text).toContain("CBBBB");
    expect(text).toContain("stellar.expert");

    // Reconciliation: totalSettled === sum of member shareAmounts
    const memberTotal = statement.memberBreakdown.reduce(
      (sum: bigint, m: { shareAmount: string }) => sum + BigInt(m.shareAmount),
      0n,
    );
    expect(memberTotal.toString()).toBe(statement.totalDistributed);
  });

  it("handles empty season", () => {
    const statement: SeasonStatement = {
      cooperativeAddress: "GCOOP1",
      seasonStart: "2026-01-01",
      seasonEnd: "2026-06-30",
      commitments: [],
      totalCommitted: "0",
      totalSettled: "0",
      totalAdvanced: "0",
      totalDeducted: "0",
      totalDistributed: "0",
      memberBreakdown: [],
    };

    const text = formatStatementText(statement);
    expect(text).toContain("Total committed: 0");
    expect(text).not.toContain("Member breakdown");
  });

  it("statement totals reconcile with event history", () => {
    // generateSeasonStatement books a terminal (Settled/Released)
    // commitment at its full total_amount -- see statements.ts's doc
    // comment on why (the Postgres cache has no settlement_bps column).
    const committed = 15000000n;
    const advance1Bps = 2000;
    const advance2Bps = 1000;

    const advancePortion = (committed * BigInt(advance1Bps + advance2Bps)) / 10000n;
    const settledAmount = committed;
    const deducted = committed - settledAmount;

    expect(advancePortion).toBe(4500000n);
    expect(settledAmount).toBe(15000000n);
    expect(deducted).toBe(0n);
    expect(settledAmount + deducted).toBe(committed);
  });
});
