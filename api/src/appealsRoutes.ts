import type { FastifyInstance } from "fastify";
import { StrKey } from "@stellar/stellar-sdk";
import { BadRequestError, ForbiddenError, HttpError, NotFoundError } from "./errors.js";
import { isOperator } from "./payouts/routes.js";
import { AppealError, decideAppeal, getAppeal, listAppealsForAddress, submitAppeal, type AppealRow } from "./db/appeals.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class ConflictError extends HttpError {
  constructor(message: string) {
    super(409, message);
  }
}

export function serializeAppeal(a: AppealRow) {
  return {
    id: a.id,
    standingEventId: a.standing_event_id,
    address: a.address,
    evidenceNote: a.evidence_note,
    evidenceUrl: a.evidence_url,
    status: a.status,
    reviewer: a.reviewer,
    decisionReason: a.decision_reason,
    decidedAt: a.decided_at,
    createdAt: a.created_at,
  };
}

function requireAddress(address: string): void {
  if (!StrKey.isValidEd25519PublicKey(address)) {
    throw new BadRequestError(`address is not a valid public key: ${address}`);
  }
}

/** Appeals process for reputation strikes (#570). */
export async function appealsRoutes(app: FastifyInstance) {
  app.post<{
    Params: { address: string };
    Body: { standingEventId?: number; evidenceNote?: string; evidenceUrl?: string };
  }>("/parties/:address/appeals", async (req, reply) => {
    const { address } = req.params;
    requireAddress(address);
    const { standingEventId, evidenceNote, evidenceUrl } = req.body ?? {};
    if (!Number.isInteger(standingEventId)) {
      throw new BadRequestError(`standingEventId must be an integer, got ${String(standingEventId)}`);
    }
    if (typeof evidenceNote !== "string" || evidenceNote.trim().length === 0) {
      throw new BadRequestError("evidenceNote is required");
    }
    try {
      const appeal = await submitAppeal({
        address,
        standingEventId: standingEventId as number,
        evidenceNote,
        evidenceUrl: evidenceUrl ?? null,
      });
      return reply.code(201).send(serializeAppeal(appeal));
    } catch (err) {
      if (err instanceof AppealError) {
        if (err.code === "EVENT_NOT_FOUND") throw new NotFoundError(err.message);
        if (err.code === "NOT_OWNER") throw new ForbiddenError(err.message);
        if (err.code === "ALREADY_PENDING") throw new ConflictError(err.message);
      }
      throw err;
    }
  });

  // Every appeal for an address, audited and visible — the issue's own
  // acceptance criterion. Public like the standing/profile read routes:
  // an appeal names no PII beyond the address itself.
  app.get<{ Params: { address: string } }>("/parties/:address/appeals", async (req) => {
    requireAddress(req.params.address);
    return { appeals: (await listAppealsForAddress(req.params.address)).map(serializeAppeal) };
  });

  app.get<{ Params: { id: string } }>("/appeals/:id", async (req) => {
    if (!UUID.test(req.params.id)) throw new BadRequestError(`id must be a UUID, got ${req.params.id}`);
    const appeal = await getAppeal(req.params.id);
    if (!appeal) throw new NotFoundError(`no appeal ${req.params.id}`);
    return serializeAppeal(appeal);
  });

  // Reviewer decision -- operator-key gated, same convention as the
  // payouts/withholding admin routes (src/payouts/routes.ts's isOperator).
  // No dedicated "reviewer" role exists yet in this codebase; the operator
  // key is this project's one standing admin boundary.
  app.post<{
    Params: { id: string };
    Body: { granted?: boolean; reason?: string; reviewer?: string };
  }>("/appeals/:id/decide", async (req, reply) => {
    if (!isOperator(req)) throw new ForbiddenError("operator key required to decide an appeal");
    if (!UUID.test(req.params.id)) throw new BadRequestError(`id must be a UUID, got ${req.params.id}`);
    const { granted, reason, reviewer } = req.body ?? {};
    if (typeof granted !== "boolean") throw new BadRequestError("granted must be a boolean");
    if (typeof reason !== "string" || reason.trim().length === 0) throw new BadRequestError("reason is required");
    if (typeof reviewer !== "string" || reviewer.trim().length === 0) throw new BadRequestError("reviewer is required");

    try {
      const decided = await decideAppeal(req.params.id, { granted, reason, reviewer });
      return reply.send(serializeAppeal(decided));
    } catch (err) {
      if (err instanceof AppealError) {
        if (err.code === "EVENT_NOT_FOUND") throw new NotFoundError(err.message);
        if (err.code === "ALREADY_DECIDED") throw new ConflictError(err.message);
      }
      throw err;
    }
  });
}
