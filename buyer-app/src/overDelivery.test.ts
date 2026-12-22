import { describe, it, expect } from "vitest";
import { canRespondToOffer, effectiveOfferStatus, formatOfferQuantity, isOfferExpired } from "./overDelivery";
import type { OverDeliveryOffer } from "./api";

const offer: OverDeliveryOffer = {
  id: "offer-1",
  contract_id: "CABC",
  quantity: 25,
  unit_price: "400",
  total_amount: "10000",
  offered_at: "2026-12-22T00:00:00.000Z",
  expires_at: "2026-12-22T06:00:00.000Z",
  status: "pending",
};

describe("buyer over-delivery offer rules (#621)", () => {
  it("keeps a pending offer actionable until its expiry instant", () => {
    expect(effectiveOfferStatus(offer, Date.parse("2026-12-22T05:59:59.000Z"))).toBe("pending");
    expect(isOfferExpired(offer, Date.parse("2026-12-22T05:59:59.000Z"))).toBe(false);
    expect(canRespondToOffer(offer, Date.parse("2026-12-22T05:59:59.000Z"))).toBe(true);
  });

  it("marks offers expired at and after the expiry instant", () => {
    expect(effectiveOfferStatus(offer, Date.parse("2026-12-22T06:00:00.000Z"))).toBe("expired");
    expect(isOfferExpired(offer, Date.parse("2026-12-22T07:00:00.000Z"))).toBe(true);
    expect(canRespondToOffer(offer, Date.parse("2026-12-22T07:00:00.000Z"))).toBe(false);
  });

  it("does not treat accepted or declined offers as actionable", () => {
    const now = Date.parse("2026-12-22T01:00:00.000Z");
    expect(canRespondToOffer({ ...offer, status: "accepted" }, now)).toBe(false);
    expect(canRespondToOffer({ ...offer, status: "declined" }, now)).toBe(false);
  });

  it("formats quantities in plain language", () => {
    expect(formatOfferQuantity(1)).toBe("1 unit");
    expect(formatOfferQuantity(1200)).toBe("1,200 units");
  });
});
