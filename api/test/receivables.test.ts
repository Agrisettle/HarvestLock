import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  InMemoryReceivablesStore,
  computeReceivableRepayment,
} from "../src/receivables.js";
import { registerReceivablesRoutes } from "../src/receivablesRoutes.js";

const COOP = "G" + "C".repeat(55);
const BUYER = "G" + "B".repeat(55);
const LENDER_A = "G" + "L".repeat(55);
const LENDER_B = "G" + "M".repeat(55);

describe("Receivables marketplace end-to-end assignment and repayment (#626)", () => {
  let app: FastifyInstance;
  let store: InMemoryReceivablesStore;

  beforeAll(async () => {
    store = new InMemoryReceivablesStore();
    app = Fastify();
    registerReceivablesRoutes(app, store);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    store.reset();
  });

  it("computes exact BigInt repayment amounts and rejects excessive rates", () => {
    // 500_000_000 principal at 450 bps (4.5%) -> 522_500_000 repayment
    expect(computeReceivableRepayment("500000000", 450)).toBe("522500000");
    expect(() => computeReceivableRepayment("500000000", 5001)).toThrow();
    expect(() => computeReceivableRepayment("0", 200)).toThrow();
  });

  it("completes full listing -> lender offers -> on-chain assignment XDR -> portfolio -> settlement repayment lifecycle", async () => {
    // Non-Locked commitments are rejected
    const draftRes = await app.inject({
      method: "POST",
      url: "/receivables/listings",
      payload: {
        contractId: "CDRAFT1",
        commitmentStatus: "Draft",
        cooperativeAddress: COOP,
        buyerAddress: BUYER,
        totalAmount: "1000000000",
        maxAdvanceAmount: "600000000",
      },
    });
    expect(draftRes.statusCode).toBe(400);

    // 1. Cooperative opts an eligible Locked commitment into the marketplace
    const listRes = await app.inject({
      method: "POST",
      url: "/receivables/listings",
      payload: {
        contractId: "CRECEIVABLE01",
        commitmentStatus: "Locked",
        cooperativeAddress: COOP,
        buyerAddress: BUYER,
        totalAmount: "1000000000",
        maxAdvanceAmount: "600000000",
      },
    });
    expect(listRes.statusCode).toBe(201);
    const listingId = listRes.json().listing.id as string;

    // 2. Two vetted lenders submit competing advance offers
    const offerARes = await app.inject({
      method: "POST",
      url: `/receivables/listings/${listingId}/offers`,
      payload: {
        lenderAddress: LENDER_A,
        advanceAmount: "500000000",
        discountRateBps: 400, // 4% -> repayment 520_000_000
      },
    });
    expect(offerARes.statusCode).toBe(201);
    const offerAId = offerARes.json().offer.id as string;
    expect(offerARes.json().offer.repaymentAmount).toBe("520000000");

    const offerBRes = await app.inject({
      method: "POST",
      url: `/receivables/listings/${listingId}/offers`,
      payload: {
        lenderAddress: LENDER_B,
        advanceAmount: "500000000",
        discountRateBps: 600,
      },
    });
    expect(offerBRes.statusCode).toBe(201);

    // Non-cooperative cannot accept an offer
    const forbiddenAccept = await app.inject({
      method: "POST",
      url: `/receivables/listings/${listingId}/offers/${offerAId}/accept`,
      payload: { cooperativeAddress: BUYER },
    });
    expect(forbiddenAccept.statusCode).toBe(403);

    // 3. Cooperative accepts Lender A's offer -> builds on-chain assignment XDR & supersedes Offer B
    const acceptRes = await app.inject({
      method: "POST",
      url: `/receivables/listings/${listingId}/offers/${offerAId}/accept`,
      payload: {
        cooperativeAddress: COOP,
        assignmentTxHash: "TXASSIGN001",
      },
    });
    expect(acceptRes.statusCode).toBe(200);
    const accepted = acceptRes.json();
    expect(accepted.listing.status).toBe("assigned");
    expect(accepted.offer.status).toBe("accepted");
    expect(typeof accepted.assignmentXdr).toBe("string");

    const decodedAssignment = JSON.parse(
      Buffer.from(accepted.assignmentXdr, "base64").toString("utf8"),
    );
    expect(decodedAssignment).toEqual({
      op: "assign_receivable",
      contractId: "CRECEIVABLE01",
      cooperative: COOP,
      lender: LENDER_A,
      advanceAmount: "500000000",
      repaymentAmount: "520000000",
    });

    // Competing offer is now rejected
    const detailRes = await app.inject({
      method: "GET",
      url: `/receivables/listings/${listingId}`,
    });
    const offerB = detailRes.json().listing.offers.find(
      (o: { lenderAddress: string }) => o.lenderAddress === LENDER_B,
    );
    expect(offerB.status).toBe("rejected");

    // 4. Lender A portfolio reflects deployed principal and expected repayment
    const portfolioBefore = await app.inject({
      method: "GET",
      url: `/receivables/lenders/${LENDER_A}/portfolio`,
    });
    expect(portfolioBefore.statusCode).toBe(200);
    expect(portfolioBefore.json()).toMatchObject({
      lenderAddress: LENDER_A,
      totalPrincipalDeployed: "500000000",
      totalExpectedRepayment: "520000000",
      totalRepaid: "0",
      assignedCount: 1,
      repaidCount: 0,
    });

    // 5. Settlement event arrives -> lender is repaid from settlement proceeds
    const settleRes = await app.inject({
      method: "POST",
      url: "/receivables/events/settlement",
      payload: {
        contractId: "CRECEIVABLE01",
        settledAmount: "1000000000",
        txHash: "TXSETTLE001",
      },
    });
    expect(settleRes.statusCode).toBe(200);
    expect(settleRes.json()).toMatchObject({
      applied: true,
      idempotent: false,
      repaidAmount: "520000000",
    });

    // Duplicate settlement event replay is idempotent (no double credit)
    const replayRes = await app.inject({
      method: "POST",
      url: "/receivables/events/settlement",
      payload: {
        contractId: "CRECEIVABLE01",
        settledAmount: "1000000000",
        txHash: "TXSETTLE001",
      },
    });
    expect(replayRes.statusCode).toBe(200);
    expect(replayRes.json()).toMatchObject({
      applied: false,
      idempotent: true,
      repaidAmount: "520000000",
    });

    // 6. Lender A portfolio now tracks completed repayment from events
    const portfolioAfter = await app.inject({
      method: "GET",
      url: `/receivables/lenders/${LENDER_A}/portfolio`,
    });
    expect(portfolioAfter.statusCode).toBe(200);
    expect(portfolioAfter.json()).toMatchObject({
      totalPrincipalDeployed: "500000000",
      totalExpectedRepayment: "520000000",
      totalRepaid: "520000000",
      assignedCount: 0,
      repaidCount: 1,
    });
    expect(portfolioAfter.json().positions[0].repaymentTxHash).toBe("TXSETTLE001");
  });
});
