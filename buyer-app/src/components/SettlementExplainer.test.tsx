import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { SettlementExplainer } from "./SettlementExplainer";
import { buildSettlementWaterfall } from "../settlementExplainer";
import type { AllocationMember, CommitmentDetail, RungSettings } from "../api";

const baseCommitment: CommitmentDetail = {
  status: "Settled",
  buyer: "GBUYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  cooperative: "GCOOPXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  warehouse_operator: "GWHXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  token: "CTOKENXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  total_amount: "10000000000", // 1000.00 USDC (7 decimals)
  advance1_bps: 1500,
  advance2_bps: 2000,
  claim_window_secs: "3600",
  remainder_window_secs: "604800",
  created_at: "1788245397",
  delivery_deadline: "1798245397",
  advance1_deadline: "0",
  advance1_claimed: true,
  advance1_expired: false,
  advance2_deadline: "0",
  advance2_claimed: true,
  advance2_expired: false,
  remainder_deadline: "0",
  remainder_funded: true,
  contracted_quantity: 1000,
  grade_price_bps: [10_000, 8_000],
  delivered_quantity: 1000,
  grade_index: 0,
  settlement_bps: 10_000,
  fx_resolved: false,
  fx_adjusted_total: "0",
  fx_shortfall_amount: "0",
  fx_shortfall_funded: false,
  fx_shortfall_deadline: "0",
  dispute_pre_status: "Draft",
  dispute_deadline: "0",
};

describe("SettlementExplainer (#604)", () => {
  it("matches on-chain payouts across all lifecycle fixtures", () => {
    const rung3: RungSettings = {
      contractId: "CXXX",
      transparencyRung: 3,
      coopMarginBps: 500,
      rung2CoopConsented: false,
      rung2BuyerConsented: false,
      rung2Active: false,
      totalMembers: 2,
      membersWithRoutes: 2,
      membersMissingRoutes: 0,
    };
    const members: AllocationMember[] = [
      { memberHash: "aa".repeat(32), shareBps: 6000, payoutAddress: "GAAA", hasPayoutRoute: true },
      { memberHash: "bb".repeat(32), shareBps: 4000, payoutAddress: "GBBB", hasPayoutRoute: true },
    ];

    const fixtures: Array<{
      name: string;
      commitment: CommitmentDetail;
      rung?: RungSettings;
      members?: AllocationMember[];
      expectedTotal: bigint;
    }> = [
      {
        name: "Settled full delivery (Rung 1)",
        commitment: baseCommitment,
        expectedTotal: 10_000_000_000n,
      },
      {
        name: "Settled partial delivery + grade deduction",
        commitment: {
          ...baseCommitment,
          delivered_quantity: 800,
          grade_index: 1,
          settlement_bps: 6400,
        },
        expectedTotal: 10_000_000_000n,
      },
      {
        name: "Settled with FX conversion shortfall",
        commitment: {
          ...baseCommitment,
          fx_resolved: true,
          fx_adjusted_total: "11000000000",
          fx_shortfall_amount: "1000000000",
          fx_shortfall_funded: true,
        },
        expectedTotal: 11_000_000_000n,
      },
      {
        name: "Settled Rung 3 margin sharing",
        commitment: baseCommitment,
        rung: rung3,
        members,
        expectedTotal: 10_000_000_000n,
      },
      {
        name: "Cancelled (advance 1 claimed, remainder refunded)",
        commitment: { ...baseCommitment, status: "Cancelled", advance2_claimed: false },
        expectedTotal: 10_000_000_000n,
      },
      {
        name: "Defaulted",
        commitment: { ...baseCommitment, status: "Defaulted" },
        expectedTotal: 10_000_000_000n,
      },
      {
        name: "Forfeited",
        commitment: { ...baseCommitment, status: "Forfeited" },
        expectedTotal: 10_000_000_000n,
      },
    ];

    for (const f of fixtures) {
      const wf = buildSettlementWaterfall(f.commitment, f.rung, f.members);
      expect(wf, f.name).not.toBeNull();
      expect(wf!.waterfallTotal, f.name).toBe(f.expectedTotal);
      expect(wf!.onChainPayoutTotal, f.name).toBe(f.expectedTotal);
    }
  });

  it("renders waterfall steps with rule links and transaction links", () => {
    render(
      <SettlementExplainer
        commitment={{ ...baseCommitment, settlement_bps: 8000, delivered_quantity: 800 }}
        contractId="CXXX"
        initialRungSettings={null}
        initialAllocationMembers={null}
      />,
    );

    expect(screen.getByRole("heading", { name: "Settlement Explainer" })).toBeInTheDocument();
    expect(screen.getByText(/Original contract value/)).toBeInTheDocument();
    expect(screen.getByText(/Delivery & grade adjustment/)).toBeInTheDocument();
    expect(screen.getByText(/Advance 1 already claimed/)).toBeInTheDocument();
    expect(screen.getByText(/Total on-chain payouts/)).toBeInTheDocument();
  });

  it("renders nothing for unfinished commitments", () => {
    const { container } = render(
      <SettlementExplainer
        commitment={{ ...baseCommitment, status: "Locked" }}
        contractId="CXXX"
        initialRungSettings={null}
        initialAllocationMembers={null}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
