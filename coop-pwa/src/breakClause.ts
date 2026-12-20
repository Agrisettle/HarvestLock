/**
 * Break-clause early exit calculation and eligibility rules (#628).
 *
 * Penalty math mirrors the Soroban contract's integer basis-point arithmetic
 * (floor division by 10_000) so the exit cost shown before confirmation
 * matches the on-chain settlement amount bit-for-bit.
 */

export interface BreakClauseCommitmentLike {
  status: string;
  buyer: string;
  cooperative: string;
  total_amount: string;
  advance1_bps: number;
  advance2_bps: number;
  advance1_claimed: boolean;
  advance2_claimed: boolean;
}

export interface BreakClauseConfig {
  enabled: boolean;
  /** Penalty rate in basis points (0..10_000, e.g. 500 = 5.00%). */
  penaltyBps: number;
  /** Optional Unix epoch seconds deadline after which break clause is closed ("0" = no deadline). */
  availableUntilSecs: string;
  exercised: boolean;
  exercisedBy?: string | null;
  exercisedAt?: string | null;
  reason?: string | null;
  txHash?: string | null;
}

export interface BreakClausePenaltyBreakdown {
  totalAmount: string;
  releasedAdvances: string;
  remainingEscrow: string;
  penaltyBps: number;
  /** Exact on-chain penalty paid to the counterparty: floor(remainingEscrow * penaltyBps / 10_000). */
  penaltyAmount: string;
  /** Net escrow remaining after deducting the break penalty. */
  netRemainingAfterPenalty: string;
}

export interface BreakClauseAvailability {
  available: boolean;
  role: "buyer" | "cooperative" | null;
  counterparty: string | null;
  reason: string | null;
}

const ACTIVE_BREAK_STATUSES = new Set(["Locked", "Funded"]);
export const MIN_BREAK_REASON_LENGTH = 10;
export const MAX_BREAK_REASON_LENGTH = 500;

function bpsFloor(amount: bigint, bps: number): bigint {
  return (amount * BigInt(bps)) / 10_000n;
}

/**
 * Computes the exact Soroban contract break-clause penalty in 7-decimal integer
 * token units:
 *   releasedAdvances = (advance1_claimed ? floor(total * advance1_bps / 10_000) : 0)
 *                    + (advance2_claimed ? floor(total * advance2_bps / 10_000) : 0)
 *   remainingEscrow  = max(0, total - releasedAdvances)
 *   penaltyAmount    = floor(remainingEscrow * penaltyBps / 10_000)
 */
export function calculateBreakClausePenalty(
  commitment: Pick<
    BreakClauseCommitmentLike,
    "total_amount" | "advance1_bps" | "advance2_bps" | "advance1_claimed" | "advance2_claimed"
  >,
  penaltyBps: number,
): BreakClausePenaltyBreakdown {
  if (!Number.isInteger(penaltyBps) || penaltyBps < 0 || penaltyBps > 10_000) {
    throw new RangeError(`penaltyBps must be an integer between 0 and 10000 (got ${penaltyBps})`);
  }
  const total = BigInt(commitment.total_amount);
  let released = 0n;
  if (commitment.advance1_claimed) {
    released += bpsFloor(total, commitment.advance1_bps);
  }
  if (commitment.advance2_claimed) {
    released += bpsFloor(total, commitment.advance2_bps);
  }
  const remaining = total > released ? total - released : 0n;
  const penalty = bpsFloor(remaining, penaltyBps);
  const netRemaining = remaining - penalty;

  return {
    totalAmount: total.toString(),
    releasedAdvances: released.toString(),
    remainingEscrow: remaining.toString(),
    penaltyBps,
    penaltyAmount: penalty.toString(),
    netRemainingAfterPenalty: netRemaining.toString(),
  };
}

export function formatPenaltyRate(penaltyBps: number): string {
  return `${(penaltyBps / 100).toFixed(2)}%`;
}

export function validateBreakReason(reason: string): { valid: boolean; error: string | null } {
  const trimmed = reason.trim();
  if (trimmed.length < MIN_BREAK_REASON_LENGTH) {
    return {
      valid: false,
      error: `Please provide a reason of at least ${MIN_BREAK_REASON_LENGTH} characters.`,
    };
  }
  if (trimmed.length > MAX_BREAK_REASON_LENGTH) {
    return {
      valid: false,
      error: `Reason must be at most ${MAX_BREAK_REASON_LENGTH} characters.`,
    };
  }
  return { valid: true, error: null };
}

export function isBreakClauseAvailable(
  commitment: BreakClauseCommitmentLike,
  config: BreakClauseConfig | null,
  viewerWallet: string | null,
  nowSecs: number = Math.floor(Date.now() / 1000),
): BreakClauseAvailability {
  if (!config || !config.enabled) {
    return { available: false, role: null, counterparty: null, reason: "Break clause is not enabled on this contract." };
  }
  if (config.exercised) {
    return { available: false, role: null, counterparty: null, reason: "Break clause has already been exercised." };
  }
  if (!ACTIVE_BREAK_STATUSES.has(commitment.status)) {
    return {
      available: false,
      role: null,
      counterparty: null,
      reason: `Break clause cannot be exercised while the commitment is ${commitment.status}.`,
    };
  }
  if (!viewerWallet) {
    return { available: false, role: null, counterparty: null, reason: "Connect a party wallet to exercise the break clause." };
  }

  let role: "buyer" | "cooperative" | null = null;
  let counterparty: string | null = null;
  if (viewerWallet === commitment.buyer) {
    role = "buyer";
    counterparty = commitment.cooperative;
  } else if (viewerWallet === commitment.cooperative) {
    role = "cooperative";
    counterparty = commitment.buyer;
  } else {
    return { available: false, role: null, counterparty: null, reason: "Only the buyer or cooperative can exercise the break clause." };
  }

  const deadlineSecs = BigInt(config.availableUntilSecs || "0");
  if (deadlineSecs > 0n && BigInt(Math.floor(nowSecs)) >= deadlineSecs) {
    return {
      available: false,
      role,
      counterparty,
      reason: "The break-clause exit window has closed.",
    };
  }

  return { available: true, role, counterparty, reason: null };
}
