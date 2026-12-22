import type { OverDeliveryOffer, OverDeliveryOfferStatus } from "./api";

/**
 * Issue #621: pure buyer-side rules for over-delivery offers. Mirrors
 * api/src/overDelivery.ts so the buyer app disables acceptance at the same
 * instant the API starts rejecting it.
 */
export function effectiveOfferStatus(
  offer: Pick<OverDeliveryOffer, "status" | "expires_at">,
  nowMs: number = Date.now(),
): OverDeliveryOfferStatus {
  if (offer.status !== "pending") return offer.status;
  const expires = Date.parse(offer.expires_at);
  if (!Number.isFinite(expires) || expires <= nowMs) return "expired";
  return "pending";
}

export function isOfferExpired(
  offer: Pick<OverDeliveryOffer, "status" | "expires_at">,
  nowMs: number = Date.now(),
): boolean {
  return effectiveOfferStatus(offer, nowMs) === "expired";
}

export function canRespondToOffer(
  offer: Pick<OverDeliveryOffer, "status" | "expires_at">,
  nowMs: number = Date.now(),
): boolean {
  return effectiveOfferStatus(offer, nowMs) === "pending";
}

export function formatOfferQuantity(quantity: number): string {
  return `${quantity.toLocaleString("en-GB")} unit${quantity === 1 ? "" : "s"}`;
}
