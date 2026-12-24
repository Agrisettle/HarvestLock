import type { FastifyInstance, FastifyRequest } from "fastify";
import { StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { authEntryAddress } from "./stellar/multiParty.js";
import { buildReceivableFundingProposal, finalizeReceivableFunding, validateReceivableFundingEnvelope } from "./stellar/receivables.js";
import { getCommitment, getReceivable, getReceivableView } from "./stellar/client.js";
import {
  completeReceivableAcceptance,
  createReceivableOffer,
  expireStaleReceivableAcceptances,
  getReceivableListing,
  getReceivableOffer,
  listLenderReceivableOffers,
  listReceivableListings,
  listReceivableOffers,
  markReceivableFunded,
  markReceivableFundingPending,
  markReceivableOfferRepaid,
  reopenReceivableOffer,
  setReceivableListing,
  startReceivableAcceptance,
  withdrawOpenReceivableOffers,
} from "./db/receivables.js";
import { pool } from "./db/pool.js";
import { walletSessionFromRequest } from "./sessionAuthRoutes.js";
import { requireKybVerified, type KybConfig } from "./kyb.js";
import { ForbiddenError, HttpError, NotFoundError, BadRequestError } from "./errors.js";
import { getTransactionStatus, submitSignedTransaction } from "./stellar/tx.js";
import { networkPassphrase } from "./stellar/rpc.js";
import { calculateRepaymentCap, MAX_RECEIVABLE_AMOUNT } from "./receivableMath.js";

const ACCEPTANCE_TTL_MS = 24 * 60 * 60 * 1000;

function requireContractId(value: string): void {
  if (!StrKey.isValidContract(value)) throw new BadRequestError("contractId is not a valid contract address");
}

function requireUuid(value: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new BadRequestError("offerId must be a UUID");
  }
}

function parseAmount(value: unknown, field: string): bigint {
  if (typeof value !== "string" || !/^[1-9]\d{0,38}$/.test(value)) {
    throw new BadRequestError(`${field} must be a positive integer string`);
  }
  const amount = BigInt(value);
  if (amount > MAX_RECEIVABLE_AMOUNT) throw new BadRequestError(`${field} exceeds the contract amount limit`);
  return amount;
}

async function sessionAddress(req: FastifyRequest): Promise<string> {
  return (await walletSessionFromRequest(req)).publicKey;
}

function serializeOffer(row: {
  id: string;
  contract_id: string;
  lender_address: string;
  principal_amount: string;
  rate_bps: number;
  status: string;
  accepted_amount?: string | null;
  repayment_cap?: string | null;
  transaction_hash?: string | null;
  acceptance_expires_at?: Date | string | null;
  created_at: Date | string;
}) {
  return {
    id: row.id,
    contractId: row.contract_id,
    lenderAddress: row.lender_address,
    principalAmount: row.principal_amount,
    rateBps: row.rate_bps,
    status: row.status,
    acceptedAmount: row.accepted_amount ?? null,
    repaymentCap: row.repayment_cap ?? null,
    transactionHash: row.transaction_hash ?? null,
    acceptanceExpiresAt: row.acceptance_expires_at
      ? new Date(row.acceptance_expires_at).toISOString()
      : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function cooperativeEntryMatches(signedEntryXdr: string, offeredEntryXdr: string, cooperativeAddress: string): boolean {
  const signed = xdr.SorobanAuthorizationEntry.fromXDR(signedEntryXdr, "base64");
  const offered = xdr.SorobanAuthorizationEntry.fromXDR(offeredEntryXdr, "base64");
  if (authEntryAddress(signed) !== cooperativeAddress || authEntryAddress(offered) !== cooperativeAddress) return false;
  if (signed.rootInvocation.toXDR("base64") !== offered.rootInvocation.toXDR("base64")) return false;
  if (signed.credentials.type === "sorobanCredentialsAddress" && offered.credentials.type === "sorobanCredentialsAddress") {
    return signed.credentials.address.signature.type !== "scvVoid" &&
      signed.credentials.address.nonce === offered.credentials.address.nonce &&
      signed.credentials.address.signatureExpirationLedger === offered.credentials.address.signatureExpirationLedger;
  }
  if (signed.credentials.type === "sorobanCredentialsAddressV2" && offered.credentials.type === "sorobanCredentialsAddressV2") {
    return signed.credentials.addressV2.signature.type !== "scvVoid" &&
      signed.credentials.addressV2.nonce === offered.credentials.addressV2.nonce &&
      signed.credentials.addressV2.signatureExpirationLedger === offered.credentials.addressV2.signatureExpirationLedger;
  }
  return false;
}

async function repaymentEvents(contractId: string, lenderAddress: string): Promise<{ amount: bigint; events: { amount: string; txHash: string | null; occurredAt: string }[] }> {
  const { rows } = await pool.query<{ amount: string | null; tx_hash: string | null; occurred_at: Date }>(
    `SELECT payload #>> '{value,amount}' AS amount, tx_hash, occurred_at
       FROM commitment_events
      WHERE contract_id = $1 AND event_type = 'Payout'
        AND payload #>> '{value,to}' = $2
      ORDER BY occurred_at, id`,
    [contractId, lenderAddress],
  );
  const events = rows.flatMap((row) => {
    if (typeof row.amount !== "string" || !/^\d+$/.test(row.amount)) return [];
    return [{
      amount: row.amount,
      txHash: row.tx_hash,
      occurredAt: row.occurred_at.toISOString(),
    }];
  });
  return {
    amount: events.reduce((total, event) => total + BigInt(event.amount), 0n),
    events,
  };
}

export function registerReceivablesRoutes(app: FastifyInstance, kyb: KybConfig): void {
  app.get("/receivables/marketplace", async () => {
    await expireStaleReceivableAcceptances();
    const listings = await listReceivableListings();
    const eligible = await Promise.all(listings.map(async (listing) => {
      const commitment = await getCommitment(listing.contract_id);
      if (commitment.status !== "Locked" && commitment.status !== "Delivered") return null;
      const [view, assignment] = await Promise.all([
        getReceivableView(listing.contract_id),
        getReceivable(listing.contract_id),
      ]);
      if (assignment || view.max === null) return null;
      return {
        contractId: listing.contract_id,
        cooperativeAddress: commitment.cooperative,
        buyerAddress: commitment.buyer,
        tokenAddress: commitment.token,
        status: commitment.status,
        receivableMin: view.min.toString(),
        receivableMax: view.max.toString(),
        atRiskReasons: view.at_risk_reasons,
      };
    }));
    const offers = await listReceivableOffers();
    const offersByContract = new Map<string, ReturnType<typeof serializeOffer>[]>();
    for (const offer of offers) {
      const existing = offersByContract.get(offer.contract_id) ?? [];
      existing.push(serializeOffer(offer));
      offersByContract.set(offer.contract_id, existing);
    }
    return {
      listings: eligible.flatMap((listing) =>
        listing ? [{ ...listing, offers: offersByContract.get(listing.contractId) ?? [] }] : [],
      ),
    };
  });

  app.post<{ Params: { contractId: string }; Body: { enabled?: unknown } }>(
    "/commitments/:contractId/receivable-listing",
    async (req) => {
      requireContractId(req.params.contractId);
      if (typeof req.body?.enabled !== "boolean") throw new BadRequestError("enabled must be a boolean");
      const cooperativeAddress = await sessionAddress(req);
      const commitment = await getCommitment(req.params.contractId);
      if (commitment.cooperative !== cooperativeAddress) throw new ForbiddenError("only this commitment's cooperative may change its listing");
      if (commitment.status !== "Locked" && commitment.status !== "Delivered") {
        throw new HttpError(409, "only locked or delivered commitments can be listed for receivable financing");
      }
      if (!req.body.enabled) {
        const { rows } = await pool.query<{ status: string }>(
          `SELECT status FROM receivable_offers
            WHERE contract_id = $1
              AND status IN ('awaiting_cooperative_signature', 'awaiting_lender_signature', 'funding_pending', 'funded')
            LIMIT 1`,
          [req.params.contractId],
        );
        if (rows[0]) throw new HttpError(409, "a commitment with accepted or funded financing cannot be delisted");
        await withdrawOpenReceivableOffers(req.params.contractId);
      } else if (await getReceivable(req.params.contractId)) {
        throw new HttpError(409, "a commitment with an existing receivable assignment cannot be listed");
      }
      await setReceivableListing(req.params.contractId, cooperativeAddress, req.body.enabled);
      return { enabled: req.body.enabled };
    },
  );

  app.post<{
    Params: { contractId: string };
    Body: { principalAmount?: unknown; rateBps?: unknown };
  }>("/commitments/:contractId/receivable-offers", async (req, reply) => {
    requireContractId(req.params.contractId);
    const lenderAddress = await sessionAddress(req);
    await requireKybVerified(kyb, lenderAddress, "lender");
    const principalAmount = parseAmount(req.body?.principalAmount, "principalAmount");
    if (!Number.isInteger(req.body?.rateBps) || Number(req.body?.rateBps) < 1 || Number(req.body?.rateBps) > 10_000) {
      throw new BadRequestError("rateBps must be an integer from 1 through 10000");
    }
    const rateBps = Number(req.body.rateBps);
    let repaymentCap: bigint;
    try {
      repaymentCap = calculateRepaymentCap(principalAmount, rateBps);
    } catch (err) {
      throw new BadRequestError(err instanceof Error ? err.message : "invalid offer amount or rate");
    }
    const listing = await getReceivableListing(req.params.contractId);
    if (!listing?.enabled) throw new NotFoundError("commitment is not listed for receivable financing");
    const commitment = await getCommitment(req.params.contractId);
    if (lenderAddress === commitment.cooperative || lenderAddress === commitment.buyer || lenderAddress === commitment.warehouse_operator) {
      throw new ForbiddenError("commitment parties cannot make lender offers on their own commitment");
    }
    if (commitment.status !== "Locked" && commitment.status !== "Delivered") {
      throw new HttpError(409, "commitment is no longer eligible for receivable financing");
    }
    const view = await getReceivableView(req.params.contractId);
    const assignment = await getReceivable(req.params.contractId);
    if (assignment || view.max === null || repaymentCap > view.max) {
      throw new HttpError(409, "offer principal exceeds the available receivable");
    }
    const offer = await createReceivableOffer({
      contractId: req.params.contractId,
      lenderAddress,
      principalAmount,
      rateBps,
    });
    return reply.code(201).send(serializeOffer(offer));
  });

  app.post<{
    Params: { offerId: string };
    Body: { acceptedAmount?: unknown };
  }>("/receivables/offers/:offerId/accept", async (req) => {
    requireUuid(req.params.offerId);
    await expireStaleReceivableAcceptances();
    const cooperativeAddress = await sessionAddress(req);
    const offer = await getReceivableOffer(req.params.offerId);
    if (!offer) throw new NotFoundError("receivable offer not found");
    const listing = await getReceivableListing(offer.contract_id);
    if (!listing?.enabled || listing.cooperative_address !== cooperativeAddress) {
      throw new ForbiddenError("only the opted-in cooperative may accept this offer");
    }
    const acceptedAmount = req.body?.acceptedAmount === undefined
      ? BigInt(offer.principal_amount)
      : parseAmount(req.body.acceptedAmount, "acceptedAmount");
    if (acceptedAmount > BigInt(offer.principal_amount)) {
      throw new BadRequestError("acceptedAmount cannot exceed the lender's offer");
    }
    const commitment = await getCommitment(offer.contract_id);
    if (commitment.cooperative !== cooperativeAddress || (commitment.status !== "Locked" && commitment.status !== "Delivered")) {
      throw new HttpError(409, "commitment is no longer eligible for receivable financing");
    }
    if (offer.lender_address === commitment.buyer || offer.lender_address === commitment.warehouse_operator) {
      throw new ForbiddenError("commitment parties cannot lend against their own commitment");
    }
    const [view, assignment] = await Promise.all([
      getReceivableView(offer.contract_id),
      getReceivable(offer.contract_id),
    ]);
    const repaymentCap = calculateRepaymentCap(acceptedAmount, offer.rate_bps);
    if (assignment || view.max === null || repaymentCap > view.max) {
      throw new HttpError(409, "repayment cap exceeds the currently available receivable");
    }
    const proposal = await buildReceivableFundingProposal({
      contractId: offer.contract_id,
      tokenAddress: commitment.token,
      lenderAddress: offer.lender_address,
      cooperativeAddress,
      principalAmount: acceptedAmount,
      repaymentCap,
    });
    let started: boolean;
    try {
      started = await startReceivableAcceptance({
        offerId: offer.id,
        cooperativeAddress,
        acceptedAmount,
        repaymentCap,
        operations: proposal.operations,
        sorobanDataXdr: proposal.sorobanDataXdr,
        cooperativeAuthEntryXdr: proposal.cooperativeAuthEntryXdr,
        expiresAt: new Date(Date.now() + ACCEPTANCE_TTL_MS),
      });
    } catch (err) {
      if (typeof err === "object" && err !== null && "code" in err && err.code === "23505") {
        throw new HttpError(409, "another offer is already being accepted for this commitment");
      }
      throw err;
    }
    if (!started) throw new HttpError(409, "offer is no longer open");
    return {
      offerId: offer.id,
      acceptedAmount: acceptedAmount.toString(),
      repaymentCap: repaymentCap.toString(),
      cooperativeAuthEntryXdr: proposal.cooperativeAuthEntryXdr,
    };
  });

  app.post<{
    Params: { offerId: string };
    Body: { signedAuthEntryXdr?: unknown };
  }>("/receivables/offers/:offerId/accept/sign", async (req) => {
    requireUuid(req.params.offerId);
    const cooperativeAddress = await sessionAddress(req);
    const signedAuthEntryXdr = req.body?.signedAuthEntryXdr;
    if (typeof signedAuthEntryXdr !== "string" || signedAuthEntryXdr.trim().length === 0) {
      throw new BadRequestError("signedAuthEntryXdr must be a non-empty string");
    }
    const offer = await getReceivableOffer(req.params.offerId);
    if (!offer) throw new NotFoundError("receivable offer not found");
    if (
      !offer.cooperative_auth_entry_xdr ||
      offer.accepted_by !== cooperativeAddress ||
      offer.status !== "awaiting_cooperative_signature"
    ) {
      throw new HttpError(409, "offer is not awaiting this cooperative's signature");
    }
    let matches: boolean;
    try {
      matches = cooperativeEntryMatches(
        signedAuthEntryXdr,
        offer.cooperative_auth_entry_xdr,
        cooperativeAddress,
      );
    } catch {
      matches = false;
    }
    if (!matches) throw new BadRequestError("signedAuthEntryXdr does not match the acceptance authorization");
    const operations = offer.acceptance_operations;
    if (!operations || !offer.acceptance_soroban_data_xdr) {
      throw new Error("receivable acceptance is missing its transaction assembly data");
    }
    for (const operation of operations) {
      for (const entry of operation.entries) {
        if (entry.address === cooperativeAddress) entry.signedEntryXdr = signedAuthEntryXdr;
      }
    }
    const unsignedTransactionXdr = await finalizeReceivableFunding({
      lenderAddress: offer.lender_address,
      operations,
      sorobanDataXdr: offer.acceptance_soroban_data_xdr,
    });
    const completed = await completeReceivableAcceptance({
      offerId: offer.id,
      cooperativeAddress,
      signedAuthEntryXdr,
      unsignedTransactionXdr,
    });
    if (!completed) throw new HttpError(409, "offer acceptance has expired or changed");
    return { offerId: offer.id, status: "awaiting_lender_signature" };
  });

  app.get<{ Params: { offerId: string } }>("/receivables/offers/:offerId/acceptance", async (req) => {
    requireUuid(req.params.offerId);
    const lenderAddress = await sessionAddress(req);
    const offer = await getReceivableOffer(req.params.offerId);
    if (!offer) throw new NotFoundError("receivable offer not found");
    if (offer.lender_address !== lenderAddress) throw new ForbiddenError("only this offer's lender may view its acceptance transaction");
    return {
      offerId: offer.id,
      status: offer.status,
      unsignedTransactionXdr: offer.status === "awaiting_lender_signature" ? offer.unsigned_transaction_xdr : null,
      acceptedAmount: offer.accepted_amount,
      repaymentCap: offer.repayment_cap,
      acceptanceExpiresAt: offer.acceptance_expires_at
        ? new Date(offer.acceptance_expires_at).toISOString()
        : null,
    };
  });

  app.post<{
    Params: { offerId: string };
    Body: { signedXdr?: unknown };
  }>("/receivables/offers/:offerId/accept/submit", async (req, reply) => {
    requireUuid(req.params.offerId);
    const lenderAddress = await sessionAddress(req);
    const signedXdr = req.body?.signedXdr;
    if (typeof signedXdr !== "string" || signedXdr.trim().length === 0) {
      throw new BadRequestError("signedXdr must be a non-empty transaction envelope");
    }
    const offer = await getReceivableOffer(req.params.offerId);
    if (!offer) throw new NotFoundError("receivable offer not found");
    if (offer.lender_address !== lenderAddress) throw new ForbiddenError("only this offer's lender may submit its funding transaction");
    if (
      offer.status !== "awaiting_lender_signature" ||
      !offer.unsigned_transaction_xdr ||
      !offer.signed_cooperative_auth_entry_xdr ||
      !offer.acceptance_operations
    ) {
      throw new HttpError(409, "offer is not ready for lender signature");
    }
    if (offer.acceptance_expires_at && new Date(offer.acceptance_expires_at).getTime() <= Date.now()) {
      await reopenReceivableOffer(offer.id);
      throw new HttpError(409, "offer acceptance has expired; ask the cooperative to accept again");
    }
    try {
      const expectedFunctionXdrs = offer.acceptance_operations.map((operation) => operation.functionXdr);
      validateReceivableFundingEnvelope({
        signedXdr,
        lenderAddress,
        cooperativeAddress: offer.accepted_by ?? "",
        expectedFunctionXdrs,
        signedCooperativeAuthEntryXdr: offer.signed_cooperative_auth_entry_xdr,
      });
    } catch (err) {
      throw new BadRequestError(err instanceof Error ? err.message : "invalid funding transaction");
    }
    const transaction = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
    const transactionHash = Buffer.from(transaction.hash()).toString("hex");
    const claimed = await markReceivableFundingPending(offer.id, transactionHash);
    if (!claimed) throw new HttpError(409, "offer funding is already being submitted");
    try {
      const result = await submitSignedTransaction(signedXdr);
      if (result.status === "SUCCESS") {
        await markReceivableFunded(offer.id);
      }
      return reply.code(result.status === "PENDING" ? 202 : 200).send({
        status: result.status,
        hash: result.hash,
      });
    } catch (err) {
      const status = await getTransactionStatus(transactionHash);
      if (status === "FAILED") await reopenReceivableOffer(offer.id);
      throw err;
    }
  });

  app.get("/receivables/portfolio", async (req) => {
    await expireStaleReceivableAcceptances();
    const lenderAddress = await sessionAddress(req);
    const offers = await listLenderReceivableOffers(lenderAddress);
    const portfolio = [];
    for (const initialOffer of offers) {
      let offer = initialOffer;
      if (offer.status === "funding_pending" && offer.transaction_hash) {
        const txStatus = await getTransactionStatus(offer.transaction_hash);
        if (txStatus === "SUCCESS") {
          await markReceivableFunded(offer.id);
          offer = (await getReceivableOffer(offer.id)) ?? offer;
        } else if (txStatus === "FAILED") {
          await reopenReceivableOffer(offer.id);
          offer = (await getReceivableOffer(offer.id)) ?? offer;
        }
      }
      let repaidAmount = 0n;
      let remainingCap: string | null = null;
      let events: { amount: string; txHash: string | null; occurredAt: string }[] = [];
      if ((offer.status === "funded" || offer.status === "repaid") && offer.repayment_cap) {
        const repayment = await repaymentEvents(offer.contract_id, lenderAddress);
        repaidAmount = repayment.amount;
        events = repayment.events;
        const cap = BigInt(offer.repayment_cap);
        remainingCap = (cap > repaidAmount ? cap - repaidAmount : 0n).toString();
        if (repaidAmount >= cap && offer.status === "funded") {
          await markReceivableOfferRepaid(offer.id);
          offer = (await getReceivableOffer(offer.id)) ?? offer;
        }
      }
      portfolio.push({
        ...serializeOffer(offer),
        acceptedAmount: offer.accepted_amount,
        repaymentCap: offer.repayment_cap,
        repaidAmount: repaidAmount.toString(),
        remainingCap,
        repaymentEvents: events,
        unsignedTransactionXdr: offer.status === "awaiting_lender_signature" ? offer.unsigned_transaction_xdr : null,
      });
    }
    return { offers: portfolio };
  });

  app.post<{ Params: { offerId: string } }>("/receivables/offers/:offerId/withdraw", async (req) => {
    requireUuid(req.params.offerId);
    const lenderAddress = await sessionAddress(req);
    const offer = await getReceivableOffer(req.params.offerId);
    if (!offer) throw new NotFoundError("receivable offer not found");
    if (offer.lender_address !== lenderAddress) throw new ForbiddenError("only this offer's lender may withdraw it");
    const { rowCount } = await pool.query(
      "UPDATE receivable_offers SET status = 'withdrawn', updated_at = now() WHERE id = $1 AND status = 'open'",
      [offer.id],
    );
    if (rowCount !== 1) throw new HttpError(409, "only an open offer may be withdrawn");
    return { ok: true };
  });

  app.get<{ Params: { contractId: string } }>("/commitments/:contractId/receivable-listing", async (req) => {
    requireContractId(req.params.contractId);
    const listing = await getReceivableListing(req.params.contractId);
    if (!listing) return { enabled: false };
    const cooperativeAddress = await sessionAddress(req);
    if (listing.cooperative_address !== cooperativeAddress) throw new ForbiddenError("only this commitment's cooperative may view listing settings");
    return { enabled: listing.enabled };
  });
}
