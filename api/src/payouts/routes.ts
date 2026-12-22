import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { pool } from "../db/pool.js";
import { BadRequestError, ForbiddenError, NotFoundError } from "../errors.js";
import {
  approveSettlementBatch,
  choosePayoutClaim,
  correctPhone,
  createPayouts,
  getPayout,
  getPayoutClaim,
  listPayouts,
  markCash,
  maskPhone,
  reissue,
  returnToCooperative,
} from "./payouts.js";
import { adapterFor, sdpModeFromEnv } from "./sdp.js";
import { assertMemberPayoutAllowed, memberSessionFromRequest } from "../memberAuthRoutes.js";

const SESSION_MS = 10 * 60_000;

export const sessionMessage = (contractId: string, timestamp: string) => `HarvestLock:payouts:${contractId}:${timestamp}`;

const sha256 = (data: string) => createHash("sha256").update(data).digest();

/** SEP-53, what Freighter's signMessage produces. */
export const sep53Hash = (message: string) => sha256(`Stellar Signed Message:\n${message}`);

export function isOperator(req: FastifyRequest): boolean {
  const key = process.env.OPERATOR_API_KEY;
  const given = req.headers["x-operator-key"];
  if (!key || key.length < 32 || typeof given !== "string") return false;
  return timingSafeEqual(sha256(key), sha256(given));
}

/**
 * The operator, or the commitment's own cooperative proving it holds the key.
 * shortcut: a signature is reusable for 10 minutes and only G... cooperatives
 * can sign; replace with real sessions when the API gets an auth model.
 */
async function authorizeCooperative(req: FastifyRequest, contractId: string): Promise<string> {
  const { rows } = await pool.query<{ cooperative_address: string }>(
    "SELECT cooperative_address FROM commitments WHERE contract_id = $1",
    [contractId],
  );
  const cooperative = rows[0]?.cooperative_address;
  const timestamp = req.headers["x-timestamp"];
  const signature = Buffer.from(String(req.headers["x-signature"] ?? ""), "base64");
  if (
    !cooperative ||
    !StrKey.isValidEd25519PublicKey(cooperative) ||
    typeof timestamp !== "string" ||
    !/^\d{13}$/.test(timestamp) ||
    Math.abs(Date.now() - Number(timestamp)) > SESSION_MS ||
    signature.length !== 64 ||
    !Keypair.fromPublicKey(cooperative).verify(sep53Hash(sessionMessage(contractId, timestamp)), signature)
  ) {
    throw new ForbiddenError("sign in as this commitment's cooperative");
  }
  return cooperative;
}

async function authorize(req: FastifyRequest, contractId: string): Promise<string> {
  if (isOperator(req)) return "operator";
  return authorizeCooperative(req, contractId);
}

function contractParam(contractId: string): string {
  if (!StrKey.isValidContract(contractId)) throw new BadRequestError("contractId is not a valid contract address");
  return contractId;
}

type ActionBody = { phoneNumber?: string; reason?: string };

export function registerPayoutRoutes(app: FastifyInstance) {
  // Resolved at boot so a bad SDP_MODE stops the deploy, not the first payout.
  const adapter = adapterFor(sdpModeFromEnv());

  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/payouts", async (req) => {
    const contractId = contractParam(req.params.contractId);
    await authorize(req, contractId);
    return {
      payouts: (await listPayouts(contractId)).map((p) => ({
        id: p.id,
        tranche: p.tranche,
        amount: p.amount,
        status: p.status,
        phone: maskPhone(p.phone),
        needsPhoneCorrection: p.status === "failed" || (!p.phone && p.status !== "paid" && p.status !== "paid_cash"),
        escalated: p.escalated_at !== null,
        batchId: p.batch_id,
        batchStatus: p.batch_status,
        txHash: p.provider_tx_hash,
        updatedAt: p.updated_at.toISOString(),
      })),
    };
  });

  // #518: the cooperative approves a settlement batch with one SEP-53
  // signature before the worker may release any member payout.
  app.post<{ Params: { contractId: string; batchId: string } }>(
    "/commitments/:contractId/payout-batches/:batchId/approve",
    async (req) => {
      const contractId = contractParam(req.params.contractId);
      const batchId = req.params.batchId;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(batchId)) {
        throw new BadRequestError("batchId is not a UUID");
      }
      const cooperative = await authorizeCooperative(req, contractId);
      await approveSettlementBatch(contractId, batchId, cooperative);
      return { ok: true };
    },
  );

  // #520: public claim landing data and the member's cash-out / keep choice.
  // The token in the SMS is the bearer secret; no phone or member hash is returned.
  app.get<{ Params: { token: string } }>("/payouts/claim/:token", async (req) => {
    return { claim: await getPayoutClaim(req.params.token) };
  });

  app.post<{ Params: { token: string }; Body: { choice?: string } }>(
    "/payouts/claim/:token/choice",
    async (req) => {
      const choice = req.body?.choice;
      if (choice !== "cash_out" && choice !== "keep") {
        throw new BadRequestError("choice must be cash_out or keep");
      }
      // A member session may carry an explicit SIM-swap / phone-change
      // cool-down. Enforce it on payout-affecting actions before the claim
      // can be changed.
      const member = await memberSessionFromRequest(req);
      if (member) await assertMemberPayoutAllowed(member);
      return { claim: await choosePayoutClaim(req.params.token, choice) };
    },
  );

  // Operator-only until the settlement trigger (#518) creates these itself.
  app.post<{ Params: { contractId: string }; Body: { tranche?: string; amount?: string } }>(
    "/commitments/:contractId/payouts",
    async (req, reply) => {
      const contractId = contractParam(req.params.contractId);
      if (!isOperator(req)) throw new ForbiddenError("operator key required");
      const { tranche, amount } = req.body;
      if (tranche !== "advance1" && tranche !== "advance2" && tranche !== "remainder") {
        throw new BadRequestError("tranche must be advance1, advance2 or remainder");
      }
      if (typeof amount !== "string" || !/^[1-9]\d{0,38}$/.test(amount)) {
        throw new BadRequestError("amount must be a positive integer string");
      }
      return reply.code(201).send({ created: await createPayouts(contractId, tranche, BigInt(amount), "operator") });
    },
  );

  const actions: Record<string, (id: string, actor: string, body: ActionBody) => Promise<void>> = {
    phone: (id, actor, body) => correctPhone(id, String(body.phoneNumber ?? ""), actor),
    resend: (id, actor) => reissue(adapter, id, actor),
    cash: (id, actor, body) => markCash(adapter, id, actor, String(body.reason ?? "")),
    return: (id, actor, body) => returnToCooperative(adapter, id, actor, String(body.reason ?? "")),
  };
  for (const [name, run] of Object.entries(actions)) {
    app.post<{ Params: { payoutId: string }; Body: ActionBody }>(`/payouts/:payoutId/${name}`, async (req) => {
      const id = req.params.payoutId;
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        throw new BadRequestError("payoutId is not a UUID");
      }
      await run(id, await authorize(req, (await getPayout(id)).contract_id), req.body);
      return { ok: true };
    });
  }

  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/reconciliation", async (req, reply) => {
    const contractId = contractParam(req.params.contractId);
    await authorize(req, contractId);
    const { rows } = await pool.query<{ day: string; report: unknown }>(
      "SELECT to_char(day, 'YYYY-MM-DD') AS day, report FROM reconciliation_reports WHERE contract_id = $1 ORDER BY day DESC LIMIT 1",
      [contractId],
    );
    if (!rows[0]) throw new NotFoundError("no reconciliation report yet");
    return reply
      .header("content-disposition", `attachment; filename="reconciliation-${contractId}-${rows[0].day}.json"`)
      .send(rows[0].report);
  });
}
