import type { FastifyInstance, FastifyRequest } from "fastify";
import { StrKey } from "@stellar/stellar-sdk";
import { getArbiters, getCommitment, type Commitment } from "./stellar/client.js";
import {
  evidenceSignatureUsed,
  getEvidence,
  getEvidenceFile,
  insertEvidence,
  listEvidence,
  timelineSources,
  type EvidenceRow,
  type TimelineSourceRows,
} from "./db/evidence.js";
import { BadRequestError, ForbiddenError, HttpError, NotFoundError } from "./errors.js";
import { isOperator } from "./payouts/routes.js";
import { SIGNATURE_MAX_AGE_SECS, verifySignedMessage } from "./mediation.js";
import {
  MAX_FILE_BYTES,
  READ_SESSION_MS,
  contentSha256,
  evidenceMessage,
  parseContent,
  readSessionMessage,
  sha256Hex,
} from "./evidence.js";

class ConflictError extends HttpError {
  constructor(message: string) {
    super(409, message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type PartyRole = "buyer" | "cooperative" | "warehouse_operator";
export type ViewerRole = PartyRole | "arbiter" | "operator";

function requireContractId(contractId: string) {
  if (!StrKey.isValidContract(contractId)) throw new BadRequestError(`not a valid contract ID: ${contractId}`);
}

function partyRole(c: Commitment, address: string): PartyRole | null {
  if (address === c.buyer) return "buyer";
  if (address === c.cooperative) return "cooperative";
  if (address === c.warehouse_operator) return "warehouse_operator";
  return null;
}

const iso = (d: Date | string) => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());

export function serializeEvidence(e: EvidenceRow) {
  return {
    id: e.id,
    disputeDeadline: e.dispute_deadline,
    submitter: e.submitter_address,
    role: e.submitter_role,
    kind: e.kind,
    note: e.note,
    reading: e.kind === "reading" ? { label: e.reading_label, value: e.reading_value, unit: e.reading_unit } : null,
    file:
      e.kind === "file"
        ? { name: e.file_name, mediaType: e.media_type, sizeBytes: e.file_size_bytes, sha256: e.file_sha256 }
        : null,
    contentSha256: e.content_sha256,
    supersedes: e.supersedes_id,
    supersededBy: e.superseded_by,
    signedMessage: e.signed_message,
    signature: e.signature,
    createdAt: iso(e.created_at),
  };
}

export type TimelineItem = {
  id: string;
  at: string;
  source: "chain" | "intake" | "mediation" | "evidence";
  type: string;
  actor: string | null;
  detail: Record<string, unknown>;
};

/**
 * Merges every source into one list, oldest first. Chain events are the
 * status changes the API observed (sms_events): `at` is when the API saw
 * them, which can trail the ledger by up to one refresh.
 */
export function buildTimeline(src: TimelineSourceRows, evidence: EvidenceRow[]): TimelineItem[] {
  const items: TimelineItem[] = [
    ...src.chain.map((r) => ({
      id: r.id,
      at: iso(r.created_at),
      source: "chain" as const,
      type: r.event_key,
      actor: null,
      detail: { occurrence: r.occurrence },
    })),
    ...src.regrades.map((r) => ({
      id: r.id,
      at: iso(r.created_at),
      source: "intake" as const,
      type: "lot_regraded",
      actor: r.assessed_by,
      detail: {
        lotId: r.lot_id,
        previousGrade: r.previous_grade,
        newGrade: r.new_grade,
        reason: r.reason,
        evidenceUrl: r.evidence_url,
      },
    })),
    ...src.bookings.map((r) => ({
      id: r.id,
      at: iso(r.created_at),
      source: "intake" as const,
      type: r.status === "cancelled" ? "delivery_slot_cancelled" : "delivery_slot_booked",
      actor: r.cooperative_address,
      detail: {
        warehouseId: r.warehouse_id,
        day: r.day instanceof Date ? r.day.toISOString().slice(0, 10) : String(r.day),
        slotTime: r.slot_time,
        quantityKg: r.quantity_kg,
      },
    })),
    ...src.mediation.map((r) => ({
      id: r.id,
      at: iso(r.created_at),
      source: "mediation" as const,
      type: r.kind === "system" ? r.body : r.kind,
      actor: r.author_address,
      detail:
        r.kind === "system"
          ? {}
          : { body: r.body, offerType: r.offer_type, cooperativeBps: r.cooperative_bps, status: r.status },
    })),
    ...evidence.map((e) => ({
      id: e.id,
      at: iso(e.created_at),
      source: "evidence" as const,
      type: e.kind,
      actor: e.submitter_address,
      detail: serializeEvidence(e),
    })),
  ];
  return items.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

export interface EvidenceRouteOptions {
  /** Seconds since epoch; tests pin it. */
  nowSecs?: () => number;
}

/** Dispute evidence and the shared timeline (issue #579). Flow: docs/dispute-evidence.md. */
export async function evidenceRoutes(app: FastifyInstance, opts: EvidenceRouteOptions) {
  const nowSecs = opts.nowSecs ?? (() => Math.floor(Date.now() / 1000));

  /**
   * Who is reading: the operator (x-operator-key), or a party or arbiter
   * proving it holds its key with a ten-minute signature over
   * readSessionMessage. Anyone else gets a 403: evidence can name people
   * and carry photos, so the timeline isn't public the way the mediation
   * thread's GET is.
   */
  async function viewer(req: FastifyRequest, contractId: string, commitment: Commitment): Promise<{ address: string | null; role: ViewerRole }> {
    if (isOperator(req)) return { address: null, role: "operator" };
    const address = req.headers["x-address"];
    const timestamp = req.headers["x-timestamp"];
    const signature = req.headers["x-signature"];
    if (
      typeof address !== "string" ||
      typeof timestamp !== "string" ||
      typeof signature !== "string" ||
      !/^\d{13}$/.test(timestamp) ||
      Math.abs(nowSecs() * 1000 - Number(timestamp)) > READ_SESSION_MS ||
      !verifySignedMessage(address, readSessionMessage(contractId, timestamp), signature)
    ) {
      throw new ForbiddenError("sign in as a party to this commitment, or its arbiter, to read the dispute timeline");
    }
    const role = partyRole(commitment, address);
    if (role) return { address, role };
    if ((await getArbiters(contractId)).includes(address)) return { address, role: "arbiter" };
    throw new ForbiddenError("only this commitment's parties and arbiter can read its dispute timeline");
  }

  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/evidence/timeline", async (req) => {
    const { contractId } = req.params;
    requireContractId(contractId);
    const commitment = await getCommitment(contractId);
    const who = await viewer(req, contractId, commitment);
    const [src, evidence] = await Promise.all([timelineSources(contractId), listEvidence(contractId)]);
    return {
      disputed: commitment.status === "Disputed",
      disputeDeadline: commitment.status === "Disputed" ? commitment.dispute_deadline.toString() : null,
      viewer: who,
      items: buildTimeline(src, evidence),
    };
  });

  app.get<{ Params: { contractId: string; evidenceId: string } }>(
    "/commitments/:contractId/evidence/:evidenceId/file",
    async (req, reply) => {
      const { contractId, evidenceId } = req.params;
      requireContractId(contractId);
      if (!UUID.test(evidenceId)) throw new BadRequestError(`evidenceId must be a UUID, got ${evidenceId}`);
      const commitment = await getCommitment(contractId);
      await viewer(req, contractId, commitment);
      const entry = await getEvidence(evidenceId);
      if (!entry || entry.contract_id !== contractId || entry.kind !== "file" || !entry.file_sha256) {
        throw new NotFoundError(`no file evidence ${evidenceId} on this commitment`);
      }
      const bytes = await getEvidenceFile(entry.file_sha256);
      if (!bytes) throw new NotFoundError(`file for evidence ${evidenceId} is missing`);
      // Always a download, never rendered in the API's origin: an uploaded
      // HTML or SVG file must not run as a page here.
      return reply
        .header("content-type", entry.media_type ?? "application/octet-stream")
        .header("content-disposition", `attachment; filename="${(entry.file_name ?? "evidence").replace(/["\\\r\n]/g, "_")}"`)
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", "default-src 'none'; sandbox")
        .header("x-content-sha256", entry.file_sha256)
        .header("cache-control", "private, no-store")
        .send(bytes);
    },
  );

  app.post<{ Params: { contractId: string }; Body: Record<string, unknown> }>(
    "/commitments/:contractId/evidence",
    // Base64 inflates a file by a third; leave room for the other fields.
    { bodyLimit: Math.ceil((MAX_FILE_BYTES * 4) / 3) + 64 * 1024 },
    async (req, reply) => {
      const { contractId } = req.params;
      requireContractId(contractId);
      const body = req.body ?? {};
      const submitter = body.submitterPublicKey;
      if (typeof submitter !== "string" || !StrKey.isValidEd25519PublicKey(submitter)) {
        throw new BadRequestError(`submitterPublicKey is not a valid public key: ${String(submitter)}`);
      }
      const content = parseContent(body);
      const supersedes = body.supersedes === undefined || body.supersedes === null ? null : String(body.supersedes);
      if (supersedes !== null && !UUID.test(supersedes)) throw new BadRequestError(`supersedes must be a UUID, got ${supersedes}`);

      const issuedAt = body.issuedAt;
      if (typeof issuedAt !== "number" || !Number.isSafeInteger(issuedAt)) throw new BadRequestError("issuedAt must be a unix time in seconds");
      if (Math.abs(nowSecs() - issuedAt) > SIGNATURE_MAX_AGE_SECS) {
        throw new BadRequestError(`signature is stale: issuedAt must be within ${SIGNATURE_MAX_AGE_SECS} seconds of the server's clock`);
      }
      const signature = body.signature;
      if (typeof signature !== "string" || signature === "") throw new BadRequestError("signature is required");

      const hash = contentSha256(content);
      const signedMessage = evidenceMessage(contractId, issuedAt, { kind: content.kind, contentSha256: hash, supersedes });
      if (!verifySignedMessage(submitter, signedMessage, signature)) {
        throw new ForbiddenError("signature does not match submitterPublicKey for this evidence");
      }
      if (await evidenceSignatureUsed(signature)) throw new ConflictError("this signature was already used");

      const commitment = await getCommitment(contractId);
      if (commitment.status !== "Disputed") {
        throw new ConflictError(`commitment is ${commitment.status}, not Disputed: evidence is only taken during a dispute`);
      }
      const role = partyRole(commitment, submitter);
      if (!role) throw new ForbiddenError("only the buyer, the cooperative and the warehouse operator can submit evidence");

      if (supersedes) {
        const old = await getEvidence(supersedes);
        if (!old || old.contract_id !== contractId) throw new NotFoundError(`no evidence ${supersedes} on this commitment`);
        if (old.submitter_address !== submitter) throw new ForbiddenError("only the party that submitted evidence can supersede it");
        if (old.superseded_by) throw new ConflictError(`evidence ${supersedes} is already superseded by ${old.superseded_by}`);
      }

      const result = await insertEvidence({
        contractId,
        disputeDeadline: commitment.dispute_deadline.toString(),
        submitter,
        role,
        kind: content.kind,
        note: content.kind === "file" ? null : content.note,
        readingLabel: content.kind === "reading" ? content.label : null,
        readingValue: content.kind === "reading" ? content.value : null,
        readingUnit: content.kind === "reading" ? content.unit : null,
        file:
          content.kind === "file"
            ? { sha256: sha256Hex(content.bytes), name: content.fileName, mediaType: content.mediaType, bytes: content.bytes }
            : null,
        contentSha256: hash,
        supersedes,
        signedMessage,
        signature,
      });
      if (!result.ok) {
        throw new ConflictError(
          result.reason === "replayed" ? "this signature was already used" : `evidence ${supersedes} is already superseded`,
        );
      }
      return reply.code(201).send(serializeEvidence(result.row));
    },
  );
}
