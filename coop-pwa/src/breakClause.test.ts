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

const baseCommitment: BreakClauseCommitmentLike = {
  status: "Locked",
  buyer: BUYER,
  cooperative: COOP,
  total_amount: "1000000000",
  advance1_bps: 1500,
  advance2_bps: 2000,
  advance1_claimed: false,
  advance2_claimed: false,
};

const activeConfig: BreakClauseConfig = {
  enabled: true,
  penaltyBps: 500,
  availableUntilSecs: "1800000000",
  exercised: false,
};

describe("Coop PWA break-clause penalty calculation & eligibility (#628)", () => {
  it("matches exact Soroban contract integer penalty calculation", () => {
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

    const odd = calculateBreakClausePenalty(
      { ...baseCommitment, total_amount: "9999999" },
      333,
    );
    expect(odd.penaltyAmount).toBe("332999");
  });

  it("identifies buyer as counterparty when cooperative exercises break clause", () => {
    expect(isBreakClauseAvailable(baseCommitment, activeConfig, COOP, 1790000000)).toEqual({
      available: true,
      role: "cooperative",
      counterparty: BUYER,
      reason: null,
    });
    expect(validateBreakReason("Crop loss from regional flooding").valid).toBe(true);
  });
});
