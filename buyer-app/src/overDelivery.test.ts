import { describe, expect, it } from "vitest";
import {
  canAcceptOverDeliveryOffer,
  computeSurplusTopUpAmount,
  formatOfferRemainingWindow,
  isOfferExpired,
  parseOfferTimestampMs,
  type OverDeliveryOffer,
} from "./overDelivery";

const BUYER = "GBUYERADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const OTHER = "GOTHERADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";

const baseOffer: OverDeliveryOffer = {
  id: "offer-1",
  contractId: "CCONTRACT",
  contractedQuantity: 1000,
  deliveredQuantity: 1200,
  surplusQuantity: 200,
  agreedUnitPrice: "1000000",
  topUpAmount: "200000000",
  status: "open",
  offeredAt: "2026-12-20T00:00:00.000Z",
  expiresAt: "2026-12-21T00:00:00.000Z",
};

describe("over-delivery offer domain logic (#621)", () => {
  it("parses both ISO-8601 strings and Unix-seconds strings cleanly, failing closed on invalid inputs", () => {
    expect(parseOfferTimestampMs("2026-12-21T00:00:00.000Z")).toBe(
      Date.parse("2026-12-21T00:00:00.000Z"),
    );
    expect(parseOfferTimestampMs("1798245397")).toBe(1798245397 * 1000);
    expect(Number.isNaN(parseOfferTimestampMs(""))).toBe(true);
    expect(Number.isNaN(parseOfferTimestampMs("not-a-date"))).toBe(true);
    expect(Number.isNaN(parseOfferTimestampMs("0"))).toBe(true);
  });

  it("computes exact BigInt surplus top-up amounts with optional grade bps", () => {
    // 1000 units for 1_000_000_000 stroops -> 200 surplus units = 200_000_000 stroops
    expect(computeSurplusTopUpAmount("1000000000", 1000, 200)).toBe("200000000");
    // Grade A+ at 105% (10500 bps) -> 210_000_000 stroops
    expect(computeSurplusTopUpAmount("1000000000", 1000, 200, 10_500)).toBe("210000000");
    expect(computeSurplusTopUpAmount("1000000000", 1000, 0)).toBe("0");
  });

  it("marks offers expired at or past expiresAt, on expired status, or on unparseable timestamps", () => {
    const expiryMs = Date.parse(baseOffer.expiresAt);
    expect(isOfferExpired(baseOffer, expiryMs - 1)).toBe(false);
    expect(isOfferExpired(baseOffer, expiryMs)).toBe(true);
    expect(isOfferExpired(baseOffer, expiryMs + 1000)).toBe(true);
    expect(isOfferExpired({ ...baseOffer, status: "expired" }, expiryMs - 60_000)).toBe(true);
    expect(isOfferExpired({ ...baseOffer, expiresAt: "invalid" }, expiryMs - 60_000)).toBe(true);
  });

  it("blocks acceptance for expired, already-decided, unauthenticated, or non-buyer callers", () => {
    const beforeExpiry = Date.parse("2026-12-20T12:00:00.000Z");
    const afterExpiry = Date.parse("2026-12-21T00:00:01.000Z");

    expect(canAcceptOverDeliveryOffer(baseOffer, BUYER, BUYER, beforeExpiry)).toEqual({
      allowed: true,
      reason: null,
    });

    const expired = canAcceptOverDeliveryOffer(baseOffer, BUYER, BUYER, afterExpiry);
    expect(expired.allowed).toBe(false);
    expect(expired.reason).toMatch(/expired/i);

    expect(canAcceptOverDeliveryOffer(baseOffer, null, BUYER, beforeExpiry).allowed).toBe(false);
    expect(canAcceptOverDeliveryOffer(baseOffer, OTHER, BUYER, beforeExpiry).allowed).toBe(false);
    expect(
      canAcceptOverDeliveryOffer({ ...baseOffer, status: "accepted" }, BUYER, BUYER, beforeExpiry)
        .allowed,
    ).toBe(false);
    expect(
      canAcceptOverDeliveryOffer({ ...baseOffer, status: "declined" }, BUYER, BUYER, beforeExpiry)
        .allowed,
    ).toBe(false);
  });

  it("formats remaining window clearly across days, hours, minutes, and expiry", () => {
    const expiryMs = Date.parse(baseOffer.expiresAt);
    expect(formatOfferRemainingWindow(baseOffer.expiresAt, expiryMs - 30_000)).toBe(
      "< 1 min remaining",
    );
    expect(formatOfferRemainingWindow(baseOffer.expiresAt, expiryMs - 2 * 60 * 60_000 - 15 * 60_000)).toBe(
      "2h 15m remaining",
    );
    expect(formatOfferRemainingWindow(baseOffer.expiresAt, expiryMs)).toBe("Expired");
  });
});
