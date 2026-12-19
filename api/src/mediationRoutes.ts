import type { FastifyInstance } from "fastify";
import { StrKey, nativeToScVal } from "@stellar/stellar-sdk";
import { getCommitment } from "./stellar/client.js";
import { buildMultiPartyProposal } from "./stellar/multiParty.js";
import { createProposal, findActiveProposal, type PendingMultisigProposal } from "./db/pendingMultisigProposals.js";
import { closeOffer, getEntry, insertEntry, listThread, setOfferProposal, signatureUsed, type MediationEntry } from "./db/mediation.js";
import { BadRequestError, ForbiddenError, HttpError, NotFoundError } from "./errors.js";
import {
  mediationMessage,
  requireBody,
  requireOfferTerms,
  requireParty,
  requireSignedBy,
  resolutionFor,
  type MediationAction,
} from "./mediation.js";

class ConflictError extends HttpError {
  constructor(message: string) {
    super(409, message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireContractId(contractId: string) {
  if (!StrKey.isValidContract(contractId)) throw new BadRequestError(`not a valid contract ID: ${contractId}`);
}

function requirePublicKey(value: unknown, field: string): string {
  if (typeof value !== "string" || !StrKey.isValidEd25519PublicKey(value)) {
    throw new BadRequestError(`${field} is not a valid public key: ${String(value)}`);
  }
  return value;
}

function requireOfferId(value: string) {
  if (!UUID.test(value)) throw new BadRequestError(`offerId must be a UUID, got ${value}`);
}

export function serializeEntry(e: MediationEntry) {
  return {
    id: e.id,
    kind: e.kind,
    author: e.author_address,
    body: e.body,
    offerType: e.offer_type,
    cooperativeBps: e.cooperative_bps,
    status: e.status,
    acceptedBy: e.accepted_by,
    proposalId: e.proposal_id,
    offerId: e.offer_id,
    signedMessage: e.signed_message,
    signature: e.signature,
    createdAt: e.created_at instanceof Date ? e.created_at.toISOString() : String(e.created_at),
  };
}

export interface MediationRouteOptions {
  serializeProposal: (row: PendingMultisigProposal) => unknown;
  proposalTtlMs: number;
  /** Seconds since epoch; tests pin it. */
  nowSecs?: () => number;
}

/**
 * Mediation thread routes (issue #582). See src/mediation.ts for why every
 * write is signed, and docs/mediation.md for the flow.
 */
export async function mediationRoutes(app: FastifyInstance, opts: MediationRouteOptions) {
  const nowSecs = opts.nowSecs ?? (() => Math.floor(Date.now() / 1000));

  /** Loads the commitment and insists it is disputed: a thread only exists while there is a dispute to settle. */
  async function disputed(contractId: string) {
    const c = await getCommitment(contractId);
    if (c.status !== "Disputed") throw new ConflictError(`commitment is ${c.status}, not Disputed: there is no dispute to mediate`);
    return { commitment: c, disputeDeadline: c.dispute_deadline.toString() };
  }

  async function requireFreshSignature(signature: unknown) {
    if (typeof signature === "string" && (await signatureUsed(signature))) {
      throw new ConflictError("this signed request was already used");
    }
  }

  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/mediation", async (req) => {
    requireContractId(req.params.contractId);
    const c = await getCommitment(req.params.contractId);
    if (c.status !== "Disputed") return { disputed: false, disputeDeadline: null, entries: [] };
    const deadline = c.dispute_deadline.toString();
    const entries = await listThread(req.params.contractId, deadline);
    return { disputed: true, disputeDeadline: deadline, entries: entries.map(serializeEntry) };
  });

  app.post<{
    Params: { contractId: string };
    Body: { authorPublicKey?: unknown; body?: unknown; issuedAt?: unknown; signature?: unknown };
  }>("/commitments/:contractId/mediation/messages", async (req, reply) => {
    const { contractId } = req.params;
    requireContractId(contractId);
    const author = requirePublicKey(req.body.authorPublicKey, "authorPublicKey");
    const body = requireBody(req.body.body);
    const action: MediationAction = { action: "message", body };
    const message = mediationMessage(contractId, req.body.issuedAt as number, action);
    requireSignedBy(author, message, req.body.signature, req.body.issuedAt, nowSecs());
    await requireFreshSignature(req.body.signature);
    const { commitment, disputeDeadline } = await disputed(contractId);
    requireParty(author, commitment, "authorPublicKey");
    const row = await insertEntry({
      contractId,
      disputeDeadline,
      kind: "message",
      authorAddress: author,
      body,
      signedMessage: message,
      signature: req.body.signature as string,
    });
    return reply.code(201).send(serializeEntry(row));
  });

  app.post<{
    Params: { contractId: string };
    Body: {
      authorPublicKey?: unknown;
      offerType?: unknown;
      cooperativeBps?: unknown;
      body?: unknown;
      issuedAt?: unknown;
      signature?: unknown;
    };
  }>("/commitments/:contractId/mediation/offers", async (req, reply) => {
    const { contractId } = req.params;
    requireContractId(contractId);
    const author = requirePublicKey(req.body.authorPublicKey, "authorPublicKey");
    const terms = requireOfferTerms(req.body.offerType, req.body.cooperativeBps);
    const body = requireBody(req.body.body);
    const action: MediationAction = { action: "offer", ...terms, body };
    const message = mediationMessage(contractId, req.body.issuedAt as number, action);
    requireSignedBy(author, message, req.body.signature, req.body.issuedAt, nowSecs());
    await requireFreshSignature(req.body.signature);
    const { commitment, disputeDeadline } = await disputed(contractId);
    requireParty(author, commitment, "authorPublicKey");
    const row = await insertEntry({
      contractId,
      disputeDeadline,
      kind: "offer",
      authorAddress: author,
      body,
      offerType: terms.offerType,
      cooperativeBps: terms.cooperativeBps,
      signedMessage: message,
      signature: req.body.signature as string,
    });
    return reply.code(201).send(serializeEntry(row));
  });

  async function openOffer(contractId: string, offerId: string, disputeDeadline: string) {
    requireOfferId(offerId);
    const offer = await getEntry(offerId);
    if (!offer || offer.kind !== "offer" || offer.contract_id !== contractId || offer.dispute_deadline !== disputeDeadline) {
      throw new NotFoundError(`no offer ${offerId} in this commitment's current dispute`);
    }
    if (offer.status !== "open") throw new ConflictError(`offer is already ${offer.status}`);
    return offer;
  }

  app.post<{
    Params: { contractId: string; offerId: string };
    Body: { accepterPublicKey?: unknown; issuedAt?: unknown; signature?: unknown };
  }>("/commitments/:contractId/mediation/offers/:offerId/accept", async (req, reply) => {
    const { contractId, offerId } = req.params;
    requireContractId(contractId);
    requireOfferId(offerId);
    const accepter = requirePublicKey(req.body.accepterPublicKey, "accepterPublicKey");
    const message = mediationMessage(contractId, req.body.issuedAt as number, { action: "accept", offerId });
    requireSignedBy(accepter, message, req.body.signature, req.body.issuedAt, nowSecs());
    await requireFreshSignature(req.body.signature);
    const { commitment, disputeDeadline } = await disputed(contractId);
    requireParty(accepter, commitment, "accepterPublicKey");
    const offer = await openOffer(contractId, offerId, disputeDeadline);
    if (offer.author_address === accepter) throw new ForbiddenError("an offer is accepted by another party, not its author");

    const { method, signers } = resolutionFor(offer.offer_type!);
    if (!signers.some((role) => commitment[role] === accepter)) {
      throw new ForbiddenError(`${method} is signed by the ${signers.join(" and ")}; accepterPublicKey must be one of them`);
    }
    for (const m of ["resolve_dispute", "resolve_dispute_split"]) {
      if (await findActiveProposal(contractId, m)) {
        throw new ConflictError(`a ${m} proposal is already in progress for this commitment; finish or let it expire first`);
      }
    }

    // Built (and simulated) before anything is recorded: a rejection by the
    // contract leaves the offer open.
    const pieces = await buildMultiPartyProposal({
      contractId,
      method,
      sourcePublicKey: accepter,
      args: method === "resolve_dispute_split" ? [nativeToScVal(offer.cooperative_bps, { type: "u32" })] : undefined,
    });
    const accepted = await closeOffer({
      offerId,
      outcome: "accepted",
      actor: accepter,
      signedMessage: message,
      signature: req.body.signature as string,
    });
    if (!accepted) throw new ConflictError("offer was closed by someone else first");
    const proposal = await createProposal({
      contractId,
      method,
      proposerAddress: accepter,
      funcXdr: pieces.funcXdr,
      sorobanDataXdr: pieces.sorobanDataXdr,
      entries: pieces.entries.map((e) => ({ address: e.address, entryXdr: e.entryXdr, signedEntryXdr: null })),
      expiresAt: new Date(Date.now() + opts.proposalTtlMs),
    });
    const linked = await setOfferProposal(offerId, proposal.id);
    return reply.code(201).send({ offer: serializeEntry(linked), proposal: opts.serializeProposal(proposal) });
  });

  app.post<{
    Params: { contractId: string; offerId: string };
    Body: { authorPublicKey?: unknown; issuedAt?: unknown; signature?: unknown };
  }>("/commitments/:contractId/mediation/offers/:offerId/withdraw", async (req) => {
    const { contractId, offerId } = req.params;
    requireContractId(contractId);
    requireOfferId(offerId);
    const author = requirePublicKey(req.body.authorPublicKey, "authorPublicKey");
    const message = mediationMessage(contractId, req.body.issuedAt as number, { action: "withdraw", offerId });
    requireSignedBy(author, message, req.body.signature, req.body.issuedAt, nowSecs());
    await requireFreshSignature(req.body.signature);
    const { disputeDeadline } = await disputed(contractId);
    const offer = await openOffer(contractId, offerId, disputeDeadline);
    if (offer.author_address !== author) throw new ForbiddenError("only the offer's author can withdraw it");
    const closed = await closeOffer({
      offerId,
      outcome: "withdrawn",
      actor: author,
      signedMessage: message,
      signature: req.body.signature as string,
    });
    if (!closed) throw new ConflictError("offer was closed by someone else first");
    return serializeEntry((await getEntry(offerId))!);
  });
}
