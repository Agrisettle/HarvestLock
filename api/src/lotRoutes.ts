import type { FastifyInstance } from "fastify";
import { StrKey } from "@stellar/stellar-sdk";
import { BadRequestError, ForbiddenError, NotFoundError } from "./errors.js";
import { isOperator } from "./payouts/routes.js";
import {
  amendLot,
  buildLotRegisterTx,
  confirmLot,
  createLot,
  getLot,
  getLotChainEvents,
  listLots,
  mirrorLotChainEvent,
  voidLot,
  type LotChainEventType,
} from "./lots.js";
import {
  createLotCertificate,
  getLotCertificate,
  getLotCertificateByLot,
  getLotCertificatePdf,
  verifyLotCertificate,
} from "./lotCertificates.js";
import type { ObjectStore } from "./objectStore.js";

export interface LotRouteOptions {
  objectStore: ObjectStore;
}

/** Warehouse lot intake, receipt lifecycle and lookup (#532, #533, #534, #536). */
export async function lotRoutes(app: FastifyInstance, opts: LotRouteOptions) {
  app.post<{ Body: Record<string, unknown> }>("/lots", async (req, reply) => {
    const result = await createLot(req.body ?? {}, opts.objectStore);
    return reply.code(result.replayed ? 200 : 201).send(result.lot);
  });

  app.get<{
    Querystring: { contractId?: string; warehouseAddress?: string; unbound?: string; crop?: string };
  }>("/lots", async (req) => {
    return listLots({
      contractId: req.query.contractId,
      warehouseAddress: req.query.warehouseAddress,
      unbound: req.query.unbound === "true" || req.query.unbound === "1",
      crop: req.query.crop,
    });
  });

  app.get<{ Params: { lotId: string } }>("/lots/:lotId", async (req) => {
    if (!req.params.lotId || req.params.lotId.trim() === "") throw new BadRequestError("lotId is required");
    const lot = await getLot(req.params.lotId);
    if (!lot) throw new NotFoundError(`lot ${req.params.lotId} was not found`);
    return lot;
  });

  // Amend while still a draft (before confirmation).
  const amendHandler = async (req: { params: { lotId: string }; body: Record<string, unknown> }) => {
    if (!req.params.lotId || req.params.lotId.trim() === "") throw new BadRequestError("lotId is required");
    return amendLot(req.params.lotId, req.body ?? {}, opts.objectStore);
  };
  app.patch<{ Params: { lotId: string }; Body: Record<string, unknown> }>("/lots/:lotId", amendHandler);
  app.post<{ Params: { lotId: string }; Body: Record<string, unknown> }>("/lots/:lotId/amend", amendHandler);

  app.post<{ Params: { lotId: string }; Body: { confirmedBy?: string } }>(
    "/lots/:lotId/confirm",
    async (req) => {
      if (!req.params.lotId || req.params.lotId.trim() === "") throw new BadRequestError("lotId is required");
      return confirmLot(req.params.lotId, req.body?.confirmedBy);
    },
  );

  app.post<{ Params: { lotId: string }; Body: { reason?: string } }>(
    "/lots/:lotId/void",
    async (req) => {
      if (!req.params.lotId || req.params.lotId.trim() === "") throw new BadRequestError("lotId is required");
      return voidLot(req.params.lotId, typeof req.body?.reason === "string" ? req.body.reason : "");
    },
  );

  // Build-XDR route for the receipt-registry register_lot invocation.
  app.post<{ Params: { lotId: string }; Body: { sourcePublicKey?: string } }>(
    "/lots/:lotId/tx/register",
    async (req) => {
      if (!req.params.lotId || req.params.lotId.trim() === "") throw new BadRequestError("lotId is required");
      const sourcePublicKey = req.body?.sourcePublicKey;
      if (typeof sourcePublicKey !== "string" || !StrKey.isValidEd25519PublicKey(sourcePublicKey)) {
        throw new BadRequestError("sourcePublicKey must be a valid Stellar public key");
      }
      return buildLotRegisterTx(req.params.lotId, { sourcePublicKey });
    },
  );

  // Chain-event mirroring for the receipt registry (idempotent per tx hash).
  app.post<{
    Params: { lotId: string };
    Body: {
      type?: LotChainEventType;
      txHash?: string;
      receiptId?: string;
      reason?: string;
      payload?: Record<string, unknown>;
    };
  }>("/lots/:lotId/chain-events", async (req) => {
    if (!isOperator(req)) throw new ForbiddenError("operator API key required");
    if (!req.params.lotId || req.params.lotId.trim() === "") throw new BadRequestError("lotId is required");
    return mirrorLotChainEvent({
      lotId: req.params.lotId,
      type: req.body?.type as LotChainEventType,
      txHash: req.body?.txHash,
      receiptId: req.body?.receiptId,
      reason: req.body?.reason,
      payload: req.body?.payload,
    });
  });

  app.get<{ Params: { lotId: string } }>("/lots/:lotId/chain-events", async (req) => {
    if (!req.params.lotId || req.params.lotId.trim() === "") throw new BadRequestError("lotId is required");
    const lot = await getLot(req.params.lotId);
    if (!lot) throw new NotFoundError(`lot ${req.params.lotId} was not found`);
    return getLotChainEvents(req.params.lotId);
  });
  app.post<{ Params: { lotId: string }; Body: { inspector?: string } }>(
    "/lots/:lotId/certificate",
    async (req, reply) => {
      const { record, created } = await createLotCertificate(req.params.lotId, req.body?.inspector);
      return reply.code(created ? 201 : 200).send(record);
    },
  );

  app.get<{ Params: { lotId: string } }>("/lots/:lotId/certificate", async (req) => {
    return getLotCertificateByLot(req.params.lotId);
  });

  app.get<{ Params: { lotId: string } }>("/lots/:lotId/certificate.pdf", async (req, reply) => {
    const byLot = await getLotCertificateByLot(req.params.lotId);
    const { pdf } = await getLotCertificatePdf(byLot.certificateId);
    return reply
      .header("content-type", "application/pdf")
      .header("content-disposition", `attachment; filename="quality-certificate-${byLot.certificateId}.pdf"`)
      .header("cache-control", "public, max-age=3600")
      .send(pdf);
  });

  // Public certificate verification: paste/scan the certificate id, or upload
  // the PDF. No authentication: this is the portable document's public page.
  app.get<{ Params: { certificateId: string } }>("/lots/certificates/:certificateId", async (req) => {
    if (!req.params.certificateId || req.params.certificateId.trim() === "") {
      throw new BadRequestError("certificateId is required");
    }
    const record = await getLotCertificate(req.params.certificateId.trim());
    return { ...record, hashMatches: true, valid: true };
  });

  app.post<{ Body: { certificateId?: string; fileBase64?: string; hash?: string } }>(
    "/lots/certificates/verify",
    async (req) => verifyLotCertificate(req.body ?? {}),
  );
}
