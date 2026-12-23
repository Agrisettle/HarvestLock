/**
 * Treasury idle-capital cost and escrow yield comparison (#557).
 */

export interface TreasuryCommitmentInput {
  contractId: string;
  amount: number;
  lockedAtIso: string;
  status: string;
}

export interface TreasuryCommitmentCost {
  contractId: string;
  amount: number;
  lockedDays: number;
  idleCost: number;
  potentialYield: number;
  netCost: number;
}

export interface TreasurySummary {
  totalLockedAmount: number;
  totalIdleCost: number;
  totalPotentialYield: number;
  totalNetCost: number;
  items: TreasuryCommitmentCost[];
}

const MS_PER_DAY = 86_400_000;
const TERMINAL = new Set(["Settled", "Cancelled"]);

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function computeIdleCapitalCost(
  commitments: readonly TreasuryCommitmentInput[],
  annualCostOfCapitalBps: number,
  escrowYieldBps = 0,
  now = new Date(),
): TreasurySummary {
  const items: TreasuryCommitmentCost[] = [];
  let totalLockedAmount = 0;
  let totalIdleCost = 0;
  let totalPotentialYield = 0;

  for (const c of commitments) {
    if (TERMINAL.has(c.status)) continue;
    const lockedMs = Math.max(0, now.getTime() - new Date(c.lockedAtIso).getTime());
    const lockedDays = Math.floor(lockedMs / MS_PER_DAY);
    const idleCost = round2(c.amount * (annualCostOfCapitalBps / 10_000) * (lockedDays / 365));
    const potentialYield = round2(c.amount * (escrowYieldBps / 10_000) * (lockedDays / 365));
    const netCost = round2(idleCost - potentialYield);

    totalLockedAmount += c.amount;
    totalIdleCost = round2(totalIdleCost + idleCost);
    totalPotentialYield = round2(totalPotentialYield + potentialYield);

    items.push({
      contractId: c.contractId,
      amount: c.amount,
      lockedDays,
      idleCost,
      potentialYield,
      netCost,
    });
  }

  return {
    totalLockedAmount,
    totalIdleCost,
    totalPotentialYield,
    totalNetCost: round2(totalIdleCost - totalPotentialYield),
    items,
  };
}
