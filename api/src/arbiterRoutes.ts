import type { FastifyInstance, FastifyRequest } from "fastify";
import { StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { getArbiters, getArbitrationView, getCommitment, type Commitment } from "./stellar/client.js";
import { buildInvokeTransaction, getContractInvocation } from "./stellar/tx.js";
import {
  arbiterRulings,
  currentDeclaration,
  disputedContractIds,
  executedRulings,
  getRuling,
  insertDeclaration,
  insertRuling,
  lastDisputeEndedAt,
  markExecuted,
  rulingByTxHash,
  type DeclarationRow,
  type RulingRow,
} from "./db/arbiter.js";
import { BadRequestError, ForbiddenError, HttpError, NotFoundError } from "./errors.js";
import { SIGNATURE_MAX_AGE_SECS, verifySignedMessage } from "./mediation.js";
import {
  arbiterActions,
  declarationMessage,
  parseRuling,
  queueSessionMessage,
  rulingMessage,
  rulingProblem,
  sha256Hex,
} from "./arbiter.js";

class ConflictError extends HttpError {
  constructor(message: string) {
    super(409, message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TX_HASH = /^[0-9a-f]{64}$/;
/** How long a signed queue session lasts, the same as the evidence timeline's. */
export const QUEUE_SESSION_MS = 10 * 60_000;

const iso = (d: Date | string | null) => (d === null ? null : d instanceof Date ? d.toISOString() : new Date(d).toISOString());

function requireContractId(contractId: string) {
  if (!StrKey.isValidContract(contractId)) throw new BadRequestError(`not a valid contract ID: ${contractId}`);
}

function requirePublicKey(value: unknown, field: string): string {
  if (typeof value !== "string" || !StrKey.isValidEd25519PublicKey(value)) {
    throw new BadRequestError(`${field} is not a valid public key: ${String(value)}`);
  }
  return value;
}

export function serializeDeclaration(d: DeclarationRow) {
  return {
    id: d.id,
    arbiter: d.arbiter_address,
    hasConflict: d.has_conflict,
    statement: d.statement,
    signedMessage: d.signed_message,
    signature: d.signature,
    createdAt: iso(d.created_at),
  };
}

export function serializeRuling(r: RulingRow) {
  return {
    id: r.id,
    arbiter: r.arbiter_address,
    declarationId: r.declaration_id,
    method: r.method,
    outcome: r.outcome,
    cooperativeBps: r.cooperative_bps,
    text: r.ruling_text,
    textSha256: r.text_sha256,
    signedMessage: r.signed_message,
    signature: r.signature,
    createdAt: iso(r.created_at),
    txHash: r.tx_hash,
    executedAt: iso(r.executed_at),
  };
}

/** The args the contract call carries for this ruling, as scValToNative decodes them back. */
function rulingArgs(r: { method: string; outcome: string; cooperative_bps: number }): xdr.ScVal[] {
  if (r.method === "arbiter_rule_split") return [nativeToScVal(r.cooperative_bps, { type: "u32" })];
  // A unit enum variant is a one-element vector holding its name as a symbol.
  return [xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(r.outcome)]), nativeToScVal(r.cooperative_bps, { type: "u32" })];
}

/** Whether a decoded on-chain call is exactly this ruling. */
export function callMatchesRuling(
  call: { contractId: string; functionName: string; args: unknown[] },
  r: Pick<RulingRow, "contract_id" | "method" | "outcome" | "cooperative_bps">,
): boolean {
  if (call.contractId !== r.contract_id || call.functionName !== r.method) return false;
  const n = (v: unknown) => (typeof v === "bigint" ? Number(v) : v);
  if (r.method === "arbiter_rule_split") return call.args.length === 1 && n(call.args[0]) === r.cooperative_bps;
  const outcome = Array.isArray(call.args[0]) ? call.args[0][0] : call.args[0];
  return call.args.length === 2 && outcome === r.outcome && n(call.args[1]) === r.cooperative_bps;
}

export interface ArbiterRouteOptions {
  /** Seconds since epoch; tests pin it. */
  nowSecs?: () => number;
}

/** Arbiter console (issue #580). Flow: docs/arbiter-console.md. */
export async function arbiterRoutes(app: FastifyInstance, opts: ArbiterRouteOptions) {
  const nowSecs = opts.nowSecs ?? (() => Math.floor(Date.now() / 1000));

  function requireFresh(issuedAt: unknown): number {
    if (typeof issuedAt !== "number" || !Number.isSafeInteger(issuedAt)) throw new BadRequestError("issuedAt must be a unix time in seconds");
    if (Math.abs(nowSecs() - issuedAt) > SIGNATURE_MAX_AGE_SECS) {
      throw new BadRequestError(`signature is stale: issuedAt must be within ${SIGNATURE_MAX_AGE_SECS} seconds of the server's clock`);
    }
    return issuedAt;
  }

  /** The commitment, if `arbiter` is one of its arbiters and it is Disputed. */
  async function assignedDispute(contractId: string, arbiter: string): Promise<Commitment> {
    const commitment = await getCommitment(contractId);
    if (!(await getArbiters(contractId)).includes(arbiter)) {
      throw new ForbiddenError("you are not an arbiter on this commitment");
    }
    if (commitment.status !== "Disputed") throw new ConflictError(`commitment is ${commitment.status}, not Disputed`);
    return commitment;
  }

  async function declarationFor(contractId: string, arbiter: string) {
    return currentDeclaration(contractId, arbiter, await lastDisputeEndedAt(contractId));
  }

  /** A no-conflict declaration for the current dispute, or a 409 saying what's missing. */
  async function requireNoConflict(contractId: string, arbiter: string): Promise<DeclarationRow> {
    const d = await declarationFor(contractId, arbiter);
    if (!d) throw new ConflictError("declare whether you have a conflict of interest before acting on this dispute");
    if (d.has_conflict) throw new ConflictError("you declared a conflict of interest on this dispute: recuse, the parties need another arbiter");
    return d;
  }

  /**
   * The disputes assigned to the caller, and only those. The caller proves
   * it holds `address` with a ten-minute signature over
   * queueSessionMessage; the list is the cached Disputed commitments that
   * name `address` as an arbiter on chain.
   */
  app.get<{ Params: { address: string } }>("/arbiters/:address/disputes", async (req: FastifyRequest<{ Params: { address: string } }>) => {
    const address = requirePublicKey(req.params.address, "address");
    const timestamp = req.headers["x-timestamp"];
    const signature = req.headers["x-signature"];
    if (
      typeof timestamp !== "string" ||
      typeof signature !== "string" ||
      !/^\d{13}$/.test(timestamp) ||
      Math.abs(nowSecs() * 1000 - Number(timestamp)) > QUEUE_SESSION_MS ||
      !verifySignedMessage(address, queueSessionMessage(address, timestamp), signature)
    ) {
      throw new ForbiddenError("sign in as this arbiter to read its queue");
    }

    const candidates = await disputedContractIds();
    const assigned: string[] = [];
    for (const contractId of candidates) {
      if ((await getArbiters(contractId)).includes(address)) assigned.push(contractId);
    }

    const now = nowSecs();
    const disputes = [];
    for (const contractId of assigned) {
      const [commitment, view, declaration, rulings] = await Promise.all([
        getCommitment(contractId),
        getArbitrationView(contractId),
        declarationFor(contractId, address),
        arbiterRulings(contractId, address),
      ]);
      // The cache can trail the chain: skip a dispute that has already ended.
      if (commitment.status !== "Disputed") continue;
      disputes.push({
        contractId,
        buyer: commitment.buyer,
        cooperative: commitment.cooperative,
        warehouseOperator: commitment.warehouse_operator,
        disputeDeadline: commitment.dispute_deadline.toString(),
        reason: view.context?.reason ?? null,
        escalated: view.context?.escalated ?? false,
        arbitration: view.arbitration
          ? { phase: view.arbitration.phase, rulingDeadline: view.arbitration.ruling_deadline.toString(), bondHeld: view.arbitration.bond_held.toString() }
          : null,
        fee: view.arbiter?.arbiter === address
          ? { amount: view.arbiter.fee_amount.toString(), bondAmount: view.arbiter.bond_amount.toString(), rulingWindowSecs: view.arbiter.ruling_window_secs.toString() }
          : null,
        actions: arbiterActions(commitment, view, address, now),
        declaration: declaration ? serializeDeclaration(declaration) : null,
        rulings: rulings.map(serializeRuling),
      });
    }
    return { arbiter: address, disputes };
  });

  app.post<{ Params: { contractId: string }; Body: Record<string, unknown> }>(
    "/commitments/:contractId/arbiter/declarations",
    async (req, reply) => {
      const { contractId } = req.params;
      requireContractId(contractId);
      const body = req.body ?? {};
      const arbiter = requirePublicKey(body.arbiterPublicKey, "arbiterPublicKey");
      if (typeof body.hasConflict !== "boolean") throw new BadRequestError("hasConflict must be true or false");
      const statement = typeof body.statement === "string" ? body.statement.trim() : "";
      if (statement === "") {
        throw new BadRequestError("statement is required: who you know among the parties, or that you know none of them");
      }
      if ([...statement].length > 2000) throw new BadRequestError("statement is longer than 2000 characters");
      const issuedAt = requireFresh(body.issuedAt);
      const signedMessage = declarationMessage(contractId, issuedAt, { hasConflict: body.hasConflict, statement });
      if (typeof body.signature !== "string" || !verifySignedMessage(arbiter, signedMessage, body.signature)) {
        throw new ForbiddenError("signature does not match arbiterPublicKey for this declaration");
      }
      const commitment = await assignedDispute(contractId, arbiter);
      try {
        const row = await insertDeclaration({
          contract_id: contractId,
          dispute_deadline: commitment.dispute_deadline.toString(),
          arbiter_address: arbiter,
          has_conflict: body.hasConflict,
          statement,
          signed_message: signedMessage,
          signature: body.signature,
        });
        return reply.code(201).send(serializeDeclaration(row));
      } catch (err) {
        if ((err as { code?: string }).code === "23505") throw new ConflictError("this signature was already used");
        throw err;
      }
    },
  );

  // accept_arbitration (#446): the fee-funded arbiter takes the case and
  // posts its bond. Only on a no-conflict declaration.
  app.post<{ Params: { contractId: string }; Body: { sourcePublicKey?: unknown } }>(
    "/commitments/:contractId/tx/accept-arbitration",
    async (req) => {
      const { contractId } = req.params;
      requireContractId(contractId);
      const arbiter = requirePublicKey(req.body?.sourcePublicKey, "sourcePublicKey");
      const commitment = await assignedDispute(contractId, arbiter);
      await requireNoConflict(contractId, arbiter);
      const actions = arbiterActions(commitment, await getArbitrationView(contractId), arbiter, nowSecs());
      if (!actions.accept) throw new ForbiddenError("you are not this commitment's fee-funded arbiter");
      if (!actions.accept.open) {
        throw new ConflictError(`arbitration can be accepted once both parties fund the fee (phase is ${actions.accept.phase})`);
      }
      const xdrOut = await buildInvokeTransaction({ contractId, method: "accept_arbitration", sourcePublicKey: arbiter });
      return { xdr: xdrOut };
    },
  );

  /**
   * Stores the signed ruling text and returns the unsigned transaction that
   * carries it out. The text becomes public once that transaction is found
   * on chain (the /execution route below).
   */
  app.post<{ Params: { contractId: string }; Body: Record<string, unknown> }>(
    "/commitments/:contractId/arbiter/rulings",
    async (req, reply) => {
      const { contractId } = req.params;
      requireContractId(contractId);
      const body = req.body ?? {};
      const arbiter = requirePublicKey(body.arbiterPublicKey, "arbiterPublicKey");
      const ruling = parseRuling(body);
      const issuedAt = requireFresh(body.issuedAt);
      const signedMessage = rulingMessage(contractId, issuedAt, ruling);
      if (typeof body.signature !== "string" || !verifySignedMessage(arbiter, signedMessage, body.signature)) {
        throw new ForbiddenError("signature does not match arbiterPublicKey for this ruling");
      }
      const commitment = await assignedDispute(contractId, arbiter);
      const declaration = await requireNoConflict(contractId, arbiter);
      const problem = rulingProblem(arbiterActions(commitment, await getArbitrationView(contractId), arbiter, nowSecs()), ruling);
      if (problem) throw new ConflictError(problem);

      // Build first: a ruling the contract would refuse is never stored.
      const unsigned = await buildInvokeTransaction({
        contractId,
        method: ruling.method,
        sourcePublicKey: arbiter,
        args: rulingArgs({ method: ruling.method, outcome: ruling.outcome, cooperative_bps: ruling.cooperativeBps }),
      });
      let row: RulingRow;
      try {
        row = await insertRuling({
          contract_id: contractId,
          dispute_deadline: commitment.dispute_deadline.toString(),
          arbiter_address: arbiter,
          declaration_id: declaration.id,
          method: ruling.method,
          outcome: ruling.outcome,
          cooperative_bps: ruling.cooperativeBps,
          ruling_text: ruling.text,
          text_sha256: sha256Hex(ruling.text),
          signed_message: signedMessage,
          signature: body.signature,
        });
      } catch (err) {
        if ((err as { code?: string }).code === "23505") throw new ConflictError("this signature was already used");
        throw err;
      }
      return reply.code(201).send({ ruling: serializeRuling(row), xdr: unsigned });
    },
  );

  /**
   * Ties a ruling to the transaction that carried it out. The transaction
   * must have succeeded and be exactly this ruling's call on this
   * commitment; since only the arbiter can make that call, nothing else
   * needs to be signed here.
   */
  app.post<{ Params: { contractId: string; rulingId: string }; Body: { txHash?: unknown } }>(
    "/commitments/:contractId/arbiter/rulings/:rulingId/execution",
    async (req) => {
      const { contractId, rulingId } = req.params;
      requireContractId(contractId);
      if (!UUID.test(rulingId)) throw new BadRequestError(`rulingId must be a UUID, got ${rulingId}`);
      const txHash = req.body?.txHash;
      if (typeof txHash !== "string" || !TX_HASH.test(txHash)) throw new BadRequestError("txHash must be a 64-character hex transaction hash");
      const ruling = await getRuling(rulingId);
      if (!ruling || ruling.contract_id !== contractId) throw new NotFoundError(`no ruling ${rulingId} on this commitment`);
      if (ruling.tx_hash === txHash) return serializeRuling(ruling);
      if (ruling.tx_hash) throw new ConflictError("this ruling is already tied to another transaction");
      if (await rulingByTxHash(txHash)) throw new ConflictError("that transaction already carries another ruling");

      const invocation = await getContractInvocation(txHash);
      if (invocation.status === "NOT_FOUND") throw new ConflictError("the transaction isn't on chain yet: try again once it confirms");
      if (invocation.status === "FAILED") throw new ConflictError("the transaction failed on chain, so this ruling wasn't carried out");
      if (!invocation.call || !callMatchesRuling(invocation.call, ruling)) {
        throw new ConflictError("that transaction isn't this ruling's call on this commitment");
      }
      if (!(await markExecuted(rulingId, txHash))) throw new ConflictError("this ruling is already tied to another transaction");
      return serializeRuling((await getRuling(rulingId))!);
    },
  );

  /**
   * The public record: every ruling carried out on chain, with its text,
   * the arbiter's signature and the conflict-of-interest declaration it was
   * made under. No sign-in: this is what the commitment's public page links.
   */
  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/rulings", async (req) => {
    const { contractId } = req.params;
    requireContractId(contractId);
    const rows = await executedRulings(contractId);
    return {
      contractId,
      rulings: rows.map((r) => ({ ...serializeRuling(r), declaration: serializeDeclaration(r.declaration) })),
    };
  });
}
