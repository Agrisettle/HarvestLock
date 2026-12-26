/**
 * Break-clause exit (#628): what a party sees before exiting early, and the
 * check that the penalty shown is the one the contract will charge.
 *
 * The contract charges `ceil(base * penaltyBps / 10_000)` (integer stroops,
 * rounded up in the counterparty's favour). The API returns that figure as
 * `penalty`; the apps recompute it here and refuse to offer the exit if the two
 * disagree, so a stale or wrong number is never confirmed by a user.
 */
export interface BreakClauseTerms {
  /** The clause can be exercised now. */
  available: boolean;
  /** Penalty as basis points of `base`. */
  penaltyBps: number;
  /** Amount the penalty is charged on, in stroops. */
  base: string;
  /** Penalty the API quotes, in stroops. */
  penalty: string;
  /** ISO time the option lapses, if it does. */
  expiresAt?: string | null;
}

export const MIN_BREAK_REASON_LENGTH = 10;
export const MAX_BREAK_REASON_LENGTH = 500;

export function computeBreakPenalty(base: bigint, penaltyBps: number): bigint {
  if (base < 0n) throw new Error("base must not be negative");
  if (!Number.isInteger(penaltyBps) || penaltyBps < 0 || penaltyBps > 10_000) {
    throw new Error("penaltyBps must be an integer from 0 to 10000");
  }
  return (base * BigInt(penaltyBps) + 9_999n) / 10_000n;
}

/** True when the quoted penalty equals the contract calculation. Malformed input is a mismatch. */
export function breakPenaltyMatches(terms: Pick<BreakClauseTerms, "base" | "penaltyBps" | "penalty">): boolean {
  try {
    return computeBreakPenalty(BigInt(terms.base), terms.penaltyBps) === BigInt(terms.penalty);
  } catch {
    return false;
  }
}

/** The typed reason must be real text: trimmed, long enough, not absurdly long. */
export function validateBreakReason(reason: string): string | null {
  const text = reason.trim();
  if (text.length < MIN_BREAK_REASON_LENGTH) {
    return `Give a reason of at least ${MIN_BREAK_REASON_LENGTH} characters.`;
  }
  if (text.length > MAX_BREAK_REASON_LENGTH) {
    return `Keep the reason under ${MAX_BREAK_REASON_LENGTH} characters.`;
  }
  return null;
}
