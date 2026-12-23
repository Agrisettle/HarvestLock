/**
 * Issue #621: over-delivery offers.
 *
 * When a cooperative delivers more than the contracted quantity, the buyer
 * gets a first-refusal offer on the surplus at the agreed unit price for a
 * limited window (PRD §7). The rules here are pure so both the API routes and
 * the unit tests share one definition of "expired" and "acceptable".
 */

export type OverDeliveryOfferStatus = "pending" | "accepted" | "declined" | "expired";

export interface OverDeliveryOffer {
  id: string;
  contract_id: string;
  quantity: number;
  /** Price per unit, in the commitment token's smallest units (decimal string). */
  unit_price: string;
  /** Total top-up amount for the whole offered quantity (decimal string). */
  total_amount: string;
  offered_at: string;
  expires_at: string;
  status: OverDeliveryOfferStatus;
}

export class OverDeliveryOfferError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 409,
  ) {
    super(message);
    this.name = "OverDeliveryOfferError";
  }
}

/** Surplus quantity: delivered above contracted, never negative. */
export function overDeliveredQuantity(contractedQuantity: number, deliveredQuantity: number): number {
  if (!Number.isFinite(contractedQuantity) || !Number.isFinite(deliveredQuantity)) return 0;
  return Math.max(0, Math.floor(deliveredQuantity) - Math.floor(contractedQuantity));
}

/**
 * The status a caller may act on. A pending offer past `expires_at` is
 * expired even before a background job or read has persisted that fact.
 */
export function effectiveOfferStatus(offer: Pick<OverDeliveryOffer, "status" | "expires_at">, nowMs: number = Date.now()): OverDeliveryOfferStatus {
  if (offer.status !== "pending") return offer.status;
  const expires = Date.parse(offer.expires_at);
  if (!Number.isFinite(expires) || expires <= nowMs) return "expired";
  return "pending";
}

export function isOfferExpired(offer: Pick<OverDeliveryOffer, "status" | "expires_at">, nowMs: number = Date.now()): boolean {
  return effectiveOfferStatus(offer, nowMs) === "expired";
}

export interface OverDeliveryTopUp {
  quantity: number;
  amount: string;
}

/**
 * Accept a pending, unexpired offer. The caller then builds and submits the
 * on-chain top-up using the returned quantity/amount. Expired offers can
 * never be accepted; already-decided offers are rejected the same way.
 */
export function acceptOverDeliveryOffer(
  offer: OverDeliveryOffer,
  nowMs: number = Date.now(),
): { offer: OverDeliveryOffer; topUp: OverDeliveryTopUp } {
  const status = effectiveOfferStatus(offer, nowMs);
  if (status === "expired") {
    throw new OverDeliveryOfferError("This over-delivery offer has expired and cannot be accepted.", 409);
  }
  if (status !== "pending") {
    throw new OverDeliveryOfferError(`This over-delivery offer is already ${status}.`, 409);
  }
  return {
    offer: { ...offer, status: "accepted" },
    topUp: { quantity: offer.quantity, amount: offer.total_amount },
  };
}

export function declineOverDeliveryOffer(offer: OverDeliveryOffer, nowMs: number = Date.now()): OverDeliveryOffer {
  const status = effectiveOfferStatus(offer, nowMs);
  if (status === "expired") {
    throw new OverDeliveryOfferError("This over-delivery offer has expired and cannot be declined.", 409);
  }
  if (status !== "pending") {
    throw new OverDeliveryOfferError(`This over-delivery offer is already ${status}.`, 409);
  }
  return { ...offer, status: "declined" };
}

export interface CreateOfferInput {
  contractId: string;
  quantity: number;
  unitPrice: string;
  expiresAt: string;
}

/**
 * Validates a new offer before it is persisted. Amounts stay as decimal
 * strings so no precision is lost at the HTTP boundary.
 */
export function validateCreateOfferInput(input: {
  contractId?: unknown;
  quantity?: unknown;
  unitPrice?: unknown;
  expiresInSecs?: unknown;
}): { contractId: string; quantity: number; unitPrice: string; expiresInSecs: number } {
  const contractId = typeof input.contractId === "string" ? input.contractId.trim() : "";
  if (!contractId) throw new OverDeliveryOfferError("contractId is required.", 400);

  const quantity = Number(input.quantity);
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new OverDeliveryOfferError("quantity must be a positive whole number of units.", 400);
  }

  const unitPrice = typeof input.unitPrice === "string" ? input.unitPrice.trim() : String(input.unitPrice ?? "");
  if (!/^\d+$/.test(unitPrice) || BigInt(unitPrice) <= 0n) {
    throw new OverDeliveryOfferError("unitPrice must be a positive integer amount in token base units.", 400);
  }

  const expiresInSecs = input.expiresInSecs === undefined ? 86_400 : Number(input.expiresInSecs);
  if (!Number.isInteger(expiresInSecs) || expiresInSecs <= 0 || expiresInSecs > 30 * 86_400) {
    throw new OverDeliveryOfferError("expiresInSecs must be a positive whole number up to 30 days.", 400);
  }

  return { contractId, quantity, unitPrice, expiresInSecs };
}

export function totalOfferAmount(quantity: number, unitPrice: string): string {
  return (BigInt(quantity) * BigInt(unitPrice)).toString();
}
