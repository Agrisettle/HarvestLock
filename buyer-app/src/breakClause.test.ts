import { describe, expect, it } from "vitest";
import {
  calculateBreakClausePenalty,
  isBreakClauseAvailable,
  validateBreakReason,
  type BreakClauseCommitmentLike,
  type BreakClauseConfig,
} from "./breakClause";

const BUYER = "GBUYERADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const COOP = "GCOOPADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const OTHER = "GOTHERADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";

const baseCommitment: BreakClauseCommitmentLike = {
  status: "Locked",
  buyer: BUYER,
  cooperative: COOP,
  total_amount: "1000000000", // 100.0000000 tokens
  advance1_bps: 1500, // 15%
  advance2_bps: 2000, // 20%
  advance1_claimed: false,
  advance2_claimed: false,
};

const activeConfig: BreakClauseConfig = {
  enabled: true,
  penaltyBps: 500, // 5.00%
  availableUntilSecs: "1800000000",
  exercised: false,
};

describe("Break-clause penalty calculation & eligibility (#628)", () => {
  it("matches exact Soroban integer basis-point floor calculation across all advance states", () => {
    // 0 advances claimed: remaining = 1_000_000_000, 5% penalty = 50_000_000
    expect(calculateBreakClausePenalty(baseCommitment, 500)).toEqual({
      totalAmount: "1000000000",
      releasedAdvances: "0",
      remainingEscrow: "1000000000",
      penaltyBps: 500,
      penaltyAmount: "50000000",
      netRemainingAfterPenalty: "950000000",
    });

    // Advance 1 claimed (15% = 150_000_000): remaining = 850_000_000, 5% penalty = 42_500_000
    expect(
      calculateBreakClausePenalty({ ...baseCommitment, advance1_claimed: true }, 500),
    ).toEqual({
      totalAmount: "1000000000",
      releasedAdvances: "150000000",
      remainingEscrow: "850000000",
      penaltyBps: 500,
      penaltyAmount: "42500000",
      netRemainingAfterPenalty: "807500000",
    });

    // Both advances claimed (35% = 350_000_000): remaining = 650_000_000, 7.5% penalty = 48_750_000
    expect(
      calculateBreakClausePenalty(
        { ...baseCommitment, advance1_claimed: true, advance2_claimed: true },
        750,
      ),
    ).toEqual({
      totalAmount: "1000000000",
      releasedAdvances: "350000000",
      remainingEscrow: "650000000",
      penaltyBps: 750,
      penaltyAmount: "48750000",
      netRemainingAfterPenalty: "601250000",
    });

    // Odd stroop rounding matches integer floor division: floor(1234567 * 333 / 10000) = 41111
    const odd = calculateBreakClausePenalty(
      { ...baseCommitment, total_amount: "1234567" },
      333,
    );
    expect(odd.penaltyAmount).toBe("41111");
    expect(odd.netRemainingAfterPenalty).toBe(String(1234567 - 41111));
  });

  it("enforces status, party identity, deadline window, and typed reason constraints", () => {
    expect(isBreakClauseAvailable(baseCommitment, activeConfig, BUYER, 1799999999)).toEqual({
      available: true,
      role: "buyer",
      counterparty: COOP,
      reason: null,
    });
    expect(isBreakClauseAvailable(baseCommitment, activeConfig, COOP, 1799999999)).toEqual({
      available: true,
      role: "cooperative",
      counterparty: BUYER,
      reason: null,
    });
    expect(isBreakClauseAvailable(baseCommitment, activeConfig, OTHER, 1799999999).available).toBe(
      false,
    );
    expect(isBreakClauseAvailable(baseCommitment, activeConfig, BUYER, 1800000000).available).toBe(
      false,
    );
    expect(
      isBreakClauseAvailable({ ...baseCommitment, status: "Settled" }, activeConfig, BUYER, 1000)
        .available,
    ).toBe(false);

    expect(validateBreakReason("too short").valid).toBe(false);
    expect(validateBreakReason("Severe drought ruined harvest expectations").valid).toBe(true);
  });
});
