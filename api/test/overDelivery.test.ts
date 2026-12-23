import { describe, it, expect } from "vitest";
import {
  acceptOverDeliveryOffer,
  declineOverDeliveryOffer,
  effectiveOfferStatus,
  isOfferExpired,
  overDeliveredQuantity,
  totalOfferAmount,
  validateCreateOfferInput,
  OverDeliveryOfferError,
  type OverDeliveryOffer,
} from "../src/overDelivery.js";

const baseOffer: OverDeliveryOffer = {
  id: "offer-1",
  contract_id: "CABC",
  quantity: 50,
  unit_price: "2000",
  total_amount: "100000",
  offered_at: "2026-12-22T00:00:00.000Z",
  expires_at: "2026-12-22T12:00:00.000Z",
  status: "pending",
};

const beforeExpiry = Date.parse("2026-12-22T11:59:59.000Z");
const atExpiry = Date.parse("2026-12-22T12:00:00.000Z");

describe("over-delivery offers (#621)", () => {
  it("computes the surplus above the contracted quantity only", () => {
    expect(overDeliveredQuantity(1000, 1125)).toBe(125);
    expect(overDeliveredQuantity(1000, 1000)).toBe(0);
    expect(overDeliveredQuantity(1000, 900)).toBe(0);
  });

  it("treats a pending offer as expired at and after its expiry instant", () => {
    expect(isOfferExpired(baseOffer, beforeExpiry)).toBe(false);
    expect(effectiveOfferStatus(baseOffer, beforeExpiry)).toBe("pending");
    expect(isOfferExpired(baseOffer, atExpiry)).toBe(true);
    expect(effectiveOfferStatus(baseOffer, atExpiry)).toBe("expired");
    expect(effectiveOfferStatus(baseOffer, atExpiry + 60_000)).toBe("expired");
  });

  it("accepts a pending unexpired offer and returns the top-up terms", () => {
    const { offer, topUp } = acceptOverDeliveryOffer(baseOffer, beforeExpiry);
    expect(offer.status).toBe("accepted");
    expect(topUp).toEqual({ quantity: 50, amount: "100000" });
  });

  it("rejects an expired offer so it can never be accepted", () => {
    expect(() => acceptOverDeliveryOffer(baseOffer, atExpiry)).toThrow(OverDeliveryOfferError);
    expect(() => acceptOverDeliveryOffer(baseOffer, atExpiry)).toThrow(/expired and cannot be accepted/);
    expect(() => acceptOverDeliveryOffer(baseOffer, atExpiry)).toThrow(
      expect.objectContaining({ statusCode: 409 }),
    );
  });

  it("rejects accepting an already accepted or declined offer", () => {
    expect(() => acceptOverDeliveryOffer({ ...baseOffer, status: "accepted" }, beforeExpiry)).toThrow(/already accepted/);
    expect(() => acceptOverDeliveryOffer({ ...baseOffer, status: "declined" }, beforeExpiry)).toThrow(/already declined/);
  });

  it("declines a pending unexpired offer and refuses expired ones", () => {
    expect(declineOverDeliveryOffer(baseOffer, beforeExpiry).status).toBe("declined");
    expect(() => declineOverDeliveryOffer(baseOffer, atExpiry)).toThrow(/expired/);
  });

  it("validates create-offer input and computes the total", () => {
    expect(validateCreateOfferInput({ contractId: "CABC", quantity: 50, unitPrice: "2000" })).toEqual({
      contractId: "CABC",
      quantity: 50,
      unitPrice: "2000",
      expiresInSecs: 86_400,
    });
    expect(totalOfferAmount(50, "2000")).toBe("100000");
    expect(() => validateCreateOfferInput({ contractId: "CABC", quantity: 0, unitPrice: "2000" })).toThrow(/positive whole number/);
    expect(() => validateCreateOfferInput({ contractId: "CABC", quantity: 1, unitPrice: "0" })).toThrow(/positive integer/);
    expect(() => validateCreateOfferInput({ contractId: "CABC", quantity: 1, unitPrice: "2", expiresInSecs: -5 })).toThrow(/expiresInSecs/);
  });
});
