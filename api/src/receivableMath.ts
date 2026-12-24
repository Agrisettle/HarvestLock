const BASIS_POINTS = 10_000n;
export const MAX_RECEIVABLE_AMOUNT = 10n ** 38n - 1n;

/** Applies a one-time fee in basis points, rounded down to token units. */
export function calculateRepaymentCap(principalAmount: bigint, rateBps: number): bigint {
  if (principalAmount <= 0n || principalAmount > MAX_RECEIVABLE_AMOUNT) {
    throw new RangeError("principalAmount is outside the contract amount range");
  }
  if (!Number.isInteger(rateBps) || rateBps < 1 || rateBps > 10_000) {
    throw new RangeError("rateBps must be an integer from 1 through 10000");
  }
  const cap = principalAmount + (principalAmount * BigInt(rateBps)) / BASIS_POINTS;
  if (cap > MAX_RECEIVABLE_AMOUNT) throw new RangeError("repayment cap exceeds the contract amount limit");
  return cap;
}
