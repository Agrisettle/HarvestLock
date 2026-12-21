import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { BadRequestError, ForbiddenError, NotFoundError } from "./errors.js";
import { isOperator, sep53Hash } from "./payouts/routes.js";
import type { ObjectStore } from "./objectStore.js";
import {
  addSupplierDocuments,
  approveSupplier,
  createSupplier,
  getCooperativeSupplierPolicy,
  getSupplier,
  getSupplierDocuments,
  listSuppliers,
  rejectSupplier,
  setCooperativeSupplierPolicy,
  suspendSupplier,
} from "./db/vouchers.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
const SESSION_MS = 10 * 60_000;

function requireUuid(value: string, field: string): void {
  if (!UUID.test(value)) throw new BadRequestError(`${field} must be a UUID, got ${value}`);
}

function requireOperator(req: FastifyRequest): string {
  if (!isOperator(req)) throw new ForbiddenError("operator API key required");
  const actor = req.headers["x-operator-actor"];
  return typeof actor === "string" && actor.trim() ? actor.trim() : "operator";
}

const policyMessage = (cooperative: string, timestamp: string) =>
  `HarvestLock:supplier-policy:${cooperative}:${timestamp}`;

function authorizePolicy(req: FastifyRequest, cooperative: string): void {
  if (isOperator(req)) return;
  const timestamp = req.headers["x-timestamp"];
  const signature = Buffer.from(String(req.headers["x-signature"] ?? ""), "base64");
  const valid =
    StrKey.isValidEd25519PublicKey(cooperative) &&
    typeof timestamp === "string" &&
    /^\d{13}$/.test(timestamp) &&
    Math.abs(Date.now() - Number(timestamp)) <= SESSION_MS &&
    signature.length === 64 &&
    Keypair.fromPublicKey(cooperative).verify(sep53Hash(policyMessage(cooperative, timestamp)), signature);
  if (!valid) throw new ForbiddenError("operator key or signed cooperative request required");
}

interface ParsedSupplierDocument {
  documentType: string;
  fileName: string;
  mediaType: string;
  sha256: string;
  sizeBytes: number;
  bytes: Buffer;
}

async function parseDocuments(value: unknown): Promise<ParsedSupplierDocument[]> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new BadRequestError("documents must be an array");
  if (value.length > 20) throw new BadRequestError("at most 20 documents are allowed per request");
  return value.map((raw, i) => {
    const doc = raw as Record<string, unknown>;
    const fileName = typeof doc?.fileName === "string" ? doc.fileName.trim() : "";
    if (!fileName) throw new BadRequestError(`documents[${i}].fileName is required`);
    const mediaType = typeof doc?.mediaType === "string" && doc.mediaType.trim()
      ? doc.mediaType.trim().toLowerCase()
      : "application/octet-stream";
    if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mediaType)) {
      throw new BadRequestError(`documents[${i}].mediaType is invalid: ${mediaType}`);
    }
    const content = doc?.contentBase64;
    if (typeof content !== "string" || content.length === 0 || !BASE64.test(content)) {
      throw new BadRequestError(`documents[${i}].contentBase64 must be base64-encoded file bytes`);
    }
    const bytes = Buffer.from(content, "base64");
    if (bytes.length === 0) throw new BadRequestError(`documents[${i}] is empty`);
    if (bytes.length > MAX_DOCUMENT_BYTES) {
      throw new BadRequestError(`documents[${i}] is larger than ${MAX_DOCUMENT_BYTES} bytes`);
    }
    const documentType = typeof doc?.documentType === "string" && doc.documentType.trim()
      ? doc.documentType.trim()
      : "other";
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return { documentType, fileName, mediaType, sha256, sizeBytes: bytes.length, bytes };
  });
}

async function storeDocuments(
  supplierId: string,
  documents: ParsedSupplierDocument[],
  objectStore: ObjectStore,
) {
  for (const doc of documents) {
    await objectStore.put(doc.sha256, doc.bytes, doc.mediaType);
  }
  return addSupplierDocuments(
    supplierId,
    documents.map(({ documentType, fileName, mediaType, sha256, sizeBytes }) => ({
      documentType,
      fileName,
      mediaType,
      sha256,
      sizeBytes,
    })),
  );
}

/**
 * Supplier onboarding and vetting (#531): application + hashed document
 * upload, operator approval/suspension, and cooperative-level region and
 * allow-list restrictions.
 */
export async function supplierRoutes(app: FastifyInstance, opts: { objectStore: ObjectStore }) {
  app.post<{
    Body: {
      name?: string;
      category?: string;
      regionCode?: string;
      stellarAddress?: string;
      payoutAddress?: string;
      contactName?: string;
      contactPhone?: string;
      documents?: unknown[];
    };
  }>("/suppliers/applications", async (req, reply) => {
    const body = req.body ?? {};
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const category = typeof body.category === "string" ? body.category.trim() : "";
    if (!name) throw new BadRequestError("name is required");
    if (!category) throw new BadRequestError("category is required");
    const stellarAddress = typeof body.stellarAddress === "string"
      ? body.stellarAddress.trim()
      : typeof body.payoutAddress === "string" ? body.payoutAddress.trim() : "";
    if (!stellarAddress) throw new BadRequestError("stellarAddress is required");
    if (!StrKey.isValidEd25519PublicKey(stellarAddress)) {
      throw new BadRequestError("stellarAddress must be a valid Stellar public key");
    }
    const regionCode = typeof body.regionCode === "string" ? body.regionCode.trim() : "";
    if (!regionCode) throw new BadRequestError("regionCode is required");
    const documents = await parseDocuments(body.documents);
    const supplier = await createSupplier(name, category, stellarAddress, {
      regionCode,
      contactName: body.contactName,
      contactPhone: body.contactPhone,
    });
    const stored = await storeDocuments(supplier.id, documents, opts.objectStore);
    return reply.code(201).send({ ...supplier, documents: stored });
  });

  app.get<{ Querystring: { status?: string; regionCode?: string } }>("/suppliers", async (req) => {
    return listSuppliers({ status: req.query.status, regionCode: req.query.regionCode });
  });

  app.get<{ Params: { supplierId: string } }>("/suppliers/:supplierId", async (req) => {
    requireUuid(req.params.supplierId, "supplierId");
    const supplier = await getSupplier(req.params.supplierId);
    if (!supplier) throw new NotFoundError(`supplier ${req.params.supplierId} was not found`);
    return { ...supplier, documents: await getSupplierDocuments(req.params.supplierId) };
  });

  app.post<{ Params: { supplierId: string }; Body: { documents?: unknown[] } }>(
    "/suppliers/:supplierId/documents",
    async (req, reply) => {
      requireUuid(req.params.supplierId, "supplierId");
      const documents = await parseDocuments(req.body?.documents);
      if (documents.length === 0) throw new BadRequestError("documents is required");
      const supplier = await getSupplier(req.params.supplierId);
      if (!supplier) throw new NotFoundError(`supplier ${req.params.supplierId} was not found`);
      const stored = await storeDocuments(req.params.supplierId, documents, opts.objectStore);
      return reply.code(201).send({ supplierId: req.params.supplierId, documents: stored });
    },
  );

  app.post<{ Params: { supplierId: string }; Body: { notes?: string } }>(
    "/suppliers/:supplierId/approve",
    async (req) => {
      requireUuid(req.params.supplierId, "supplierId");
      const actor = requireOperator(req);
      return approveSupplier(req.params.supplierId, actor, req.body?.notes);
    },
  );

  app.post<{ Params: { supplierId: string }; Body: { reason?: string } }>(
    "/suppliers/:supplierId/suspend",
    async (req) => {
      requireUuid(req.params.supplierId, "supplierId");
      const actor = requireOperator(req);
      const reason = typeof req.body?.reason === "string" ? req.body.reason : "";
      return suspendSupplier(req.params.supplierId, actor, reason);
    },
  );

  app.post<{ Params: { supplierId: string }; Body: { reason?: string } }>(
    "/suppliers/:supplierId/reject",
    async (req) => {
      requireUuid(req.params.supplierId, "supplierId");
      const actor = requireOperator(req);
      const reason = typeof req.body?.reason === "string" ? req.body.reason : "";
      return rejectSupplier(req.params.supplierId, actor, reason);
    },
  );

  app.put<{
    Params: { cooperativeAddress: string };
    Body: { restrictToRegion?: boolean; regionCode?: string | null; allowedSupplierIds?: string[] };
  }>("/cooperatives/:cooperativeAddress/supplier-policy", async (req) => {
    const cooperative = req.params.cooperativeAddress;
    if (!StrKey.isValidEd25519PublicKey(cooperative)) {
      throw new BadRequestError("cooperativeAddress must be a valid Stellar public key");
    }
    authorizePolicy(req, cooperative);
    const body = req.body ?? {};
    if (body.allowedSupplierIds !== undefined && !Array.isArray(body.allowedSupplierIds)) {
      throw new BadRequestError("allowedSupplierIds must be an array");
    }
    return setCooperativeSupplierPolicy(cooperative, {
      restrictToRegion: body.restrictToRegion === true,
      regionCode: body.regionCode ?? null,
      allowedSupplierIds: body.allowedSupplierIds,
    });
  });

  app.get<{ Params: { cooperativeAddress: string } }>(
    "/cooperatives/:cooperativeAddress/supplier-policy",
    async (req) => {
      const cooperative = req.params.cooperativeAddress;
      if (!StrKey.isValidEd25519PublicKey(cooperative)) {
        throw new BadRequestError("cooperativeAddress must be a valid Stellar public key");
      }
      return { policy: await getCooperativeSupplierPolicy(cooperative) };
    },
  );
}
