import type { FastifyInstance } from "fastify";
import {
  type AssignmentXdrBuilder,
  type ReceivableListingStatus,
  type ReceivablesStore,
} from "./receivables.js";

export interface RegisterReceivablesRoutesOptions {
  buildAssignmentXdr?: AssignmentXdrBuilder;
}

/**
 * HTTP routes for the lender receivables marketplace (#626):
 *   POST /receivables/listings
 *   GET  /receivables/listings
 *   GET  /receivables/listings/:listingId
 *   POST /receivables/listings/:listingId/offers
 *   POST /receivables/listings/:listingId/offers/:offerId/accept
 *   POST /receivables/events/settlement
 *   GET  /receivables/lenders/:lenderAddress/portfolio
 */
export function registerReceivablesRoutes(
  app: FastifyInstance,
  store: ReceivablesStore,
  options: RegisterReceivablesRoutesOptions = {},
): void {
  app.post<{
    Body: {
      contractId: string;
      commitmentStatus?: string;
      cooperativeAddress: string;
      buyerAddress: string;
      totalAmount: string;
      maxAdvanceAmount: string;
    };
  }>("/receivables/listings", async (req, reply) => {
    try {
      const listing = await store.createListing({
        contractId: req.body.contractId,
        commitmentStatus: req.body.commitmentStatus ?? "Locked",
        cooperativeAddress: req.body.cooperativeAddress,
        buyerAddress: req.body.buyerAddress,
        totalAmount: req.body.totalAmount,
        maxAdvanceAmount: req.body.maxAdvanceAmount,
      });
      return reply.code(201).send({ listing });
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get<{ Querystring: { status?: ReceivableListingStatus } }>(
    "/receivables/listings",
    async (req) => {
      const items = await store.listListings(req.query.status);
      return { items };
    },
  );

  app.get<{ Params: { listingId: string } }>(
    "/receivables/listings/:listingId",
    async (req, reply) => {
      const listing = await store.getListing(req.params.listingId);
      if (!listing) return reply.code(404).send({ error: "Listing not found" });
      return { listing };
    },
  );

  app.post<{
    Params: { listingId: string };
    Body: {
      lenderAddress: string;
      advanceAmount: string;
      discountRateBps: number;
    };
  }>("/receivables/listings/:listingId/offers", async (req, reply) => {
    try {
      const offer = await store.submitOffer({
        listingId: req.params.listingId,
        lenderAddress: req.body.lenderAddress,
        advanceAmount: req.body.advanceAmount,
        discountRateBps: req.body.discountRateBps,
      });
      return reply.code(201).send({ offer });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(message.includes("not found") ? 404 : 400).send({ error: message });
    }
  });

  app.post<{
    Params: { listingId: string; offerId: string };
    Body: { cooperativeAddress: string; assignmentTxHash?: string };
  }>("/receivables/listings/:listingId/offers/:offerId/accept", async (req, reply) => {
    try {
      const result = await store.acceptOffer({
        listingId: req.params.listingId,
        offerId: req.params.offerId,
        cooperativeAddress: req.body.cooperativeAddress,
        assignmentTxHash: req.body.assignmentTxHash,
        buildAssignmentXdr: options.buildAssignmentXdr,
      });
      return reply.code(200).send(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = message.includes("not found")
        ? 404
        : message.includes("Only the listing cooperative")
          ? 403
          : 400;
      return reply.code(code).send({ error: message });
    }
  });

  app.post<{
    Body: {
      contractId: string;
      settledAmount: string;
      txHash: string;
      settledAt?: string;
    };
  }>("/receivables/events/settlement", async (req, reply) => {
    try {
      const result = await store.recordSettlementRepayment(req.body);
      return reply.code(200).send(result);
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get<{ Params: { lenderAddress: string } }>(
    "/receivables/lenders/:lenderAddress/portfolio",
    async (req, reply) => {
      try {
        const portfolio = await store.getLenderPortfolio(req.params.lenderAddress);
        return portfolio;
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );
}
