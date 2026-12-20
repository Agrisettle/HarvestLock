/**
 * Over-delivery first-refusal offer logic for the buyer app (#621).
 *
 * When a cooperative delivers more than the contracted quantity, the buyer
 * gets first refusal on the surplus at the agreed price within an expiry
 * window. Acceptance builds an on-chain top-up transaction; expired offers
 * are strictly blocked (fail-closed on missing/invalid timestamps).
 */

export type OverDeliveryOfferStatus = "open" | "accepted" | "declined" | "expired";

export interface OverDeliveryOffer {
  id: string;
  contractId: string;
  contractedQuantity: number;
  deliveredQuantity: number;
  surplusQuantity: number;
  /** Agreed token amount per quantity unit (7-decimal integer units as string). */
  agreedUnitPrice: string;
  /** Exact on-chain top-up required to accept the surplus (7-decimal integer units as string). */
  topUpAmount: string;
  status: OverDeliveryOfferStatus;
  offeredAt: string;
  expiresAt: string;
  decidedAt?: string | null;
  txHash?: string | null;
}

export interface OverDeliveryEligibility {
  allowed: boolean;
  reason: string | null;
}

/**
 * Parses an offer timestamp expressed either as a Unix epoch in seconds
 * (numeric string such as `"1798245397"`) or an ISO-8601 date string.
 * Returns `NaN` for empty or unparseable values so expiry checks fail closed.
 */
export function parseOfferTimestampMs(value: string | number): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return Number.NaN;
    return value > 1e12 ? value : value * 1000;
  }
  const trimmed = value.trim();
  if (!trimmed) return Number.NaN;
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num) || num <= 0) return Number.NaN;
    return num > 1e12 ? num : num * 1000;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/**
 * Exact integer BigInt top-up calculation for surplus delivery at the agreed
 * contract price, optionally scaled by a grade basis-point adjustment
 * (default 10_000 = 100.00%).
 */
export function computeSurplusTopUpAmount(
  totalAmount: string,
  contractedQuantity: number,
  surplusQuantity: number,
  gradePriceBps: number = 10_000,
): string {
  if (!Number.isInteger(contractedQuantity) || contractedQuantity <= 0) {
    throw new RangeError("contractedQuantity must be a positive integer");
  }
  if (!Number.isInteger(surplusQuantity) || surplusQuantity <= 0) {
    return "0";
  }
  if (!Number.isInteger(gradePriceBps) || gradePriceBps < 0) {
    throw new RangeError("gradePriceBps must be a non-negative integer");
  }
  const total = BigInt(totalAmount);
  if (total <= 0n) return "0";
  const topUp =
    (total * BigInt(surplusQuantity) * BigInt(gradePriceBps)) /
    (BigInt(contractedQuantity) * 10_000n);
  return topUp.toString();
}

/**
 * Returns true if an over-delivery offer is expired or has an unreadable
 * expiry timestamp (fail-closed: never allow accepting an offer whose
 * window cannot be verified as open).
 */
export function isOfferExpired(
  offer: Pick<OverDeliveryOffer, "status" | "expiresAt">,
  nowMs: number = Date.now(),
): boolean {
  if (offer.status === "expired") return true;
  const expiresAtMs = parseOfferTimestampMs(offer.expiresAt);
  if (!Number.isFinite(expiresAtMs)) return true;
  return nowMs >= expiresAtMs;
}

/**
 * Determines whether the connected wallet can accept an over-delivery offer
 * at `nowMs`. Enforces status, expiry window, buyer identity, and positive
 * surplus/top-up invariants.
 */
export function canAcceptOverDeliveryOffer(
  offer: OverDeliveryOffer,
  viewerWallet: string | null,
  buyerAddress: string,
  nowMs: number = Date.now(),
): OverDeliveryEligibility {
  if (offer.status === "accepted") {
    return { allowed: false, reason: "This over-delivery offer has already been accepted." };
  }
  if (offer.status === "declined") {
    return { allowed: false, reason: "This over-delivery offer has already been declined." };
  }
  if (isOfferExpired(offer, nowMs)) {
    return {
      allowed: false,
      reason: "This over-delivery offer has expired and can no longer be accepted.",
    };
  }
  if (!viewerWallet) {
    return { allowed: false, reason: "Connect the buyer wallet to respond to this offer." };
  }
  if (viewerWallet !== buyerAddress) {
    return {
      allowed: false,
      reason: "Only the commitment buyer can accept or decline this over-delivery offer.",
    };
  }
  if (!Number.isFinite(offer.surplusQuantity) || offer.surplusQuantity <= 0) {
    return { allowed: false, reason: "No surplus quantity is available for top-up." };
  }
  try {
    if (BigInt(offer.topUpAmount) <= 0n) {
      return { allowed: false, reason: "Top-up amount must be greater than zero." };
    }
  } catch {
    return { allowed: false, reason: "Top-up amount is invalid." };
  }
  return { allowed: true, reason: null };
}

/**
 * Human-readable remaining acceptance window for display alongside the UTC
 * deadline timestamp.
 */
export function formatOfferRemainingWindow(
  expiresAt: string,
  nowMs: number = Date.now(),
): string {
  const expiresAtMs = parseOfferTimestampMs(expiresAt);
  if (!Number.isFinite(expiresAtMs)) return "Expired";
  const diffMs = expiresAtMs - nowMs;
  if (diffMs <= 0) return "Expired";
  const totalMinutes = Math.floor(diffMs / 60_000);
  if (totalMinutes < 1) return "< 1 min remaining";
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h remaining` : `${days}d remaining`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m remaining` : `${hours}h remaining`;
  }
  return `${minutes}m remaining`;
}
