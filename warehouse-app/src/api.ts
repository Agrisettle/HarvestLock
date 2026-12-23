import type { AvailableActionsResponse } from "./availableActions";
import { withRetry } from "./retry";
import { OfflineRedemptionError, setOfflineIdentity as setRedemptionOfflineIdentity, clearQueuedRedemptionsForIdentity } from "./offlineRedemptionQueue";
import { createSessionClient, isSessionExpiredError, SessionExpiredError, type SessionState } from "../../packages/session/src/index";

export { isSessionExpiredError, SessionExpiredError };
export type { SessionState };

const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:3000";

let challengeSigner: ((challenge: string, address: string) => Promise<string>) | null = null;
let offlineHooks: {
  setIdentity?: (identity: string | null) => void;
  clear?: (identity: string | null) => Promise<unknown> | unknown;
} = {};

/** Registers the connected wallet's SEP-53 message signer and offline-queue cleanup hooks (#508). */
export function configureApiSession(opts: {
  signChallenge: (challenge: string, address: string) => Promise<string>;
  setOfflineIdentity?: (identity: string | null) => void;
  clearOfflineActions?: (identity: string | null) => Promise<unknown> | unknown;
}): void {
  challengeSigner = opts.signChallenge;
  offlineHooks = { setIdentity: opts.setOfflineIdentity, clear: opts.clearOfflineActions };
}

const session = createSessionClient({
  apiUrl: API_URL,
  fetchImpl: (input, init) => (init === undefined ? fetch(input) : fetch(input, init)),
  signChallenge: (challenge, address) => {
    if (!challengeSigner) throw new Error("Connect a wallet before signing in");
    return challengeSigner(challenge, address);
  },
  onStateChange: (state) => {
    const identity = state.status === "authenticated" ? state.address : null;
    setRedemptionOfflineIdentity(identity);
    offlineHooks.setIdentity?.(identity);
  },
  onSignOut: async (identity) => {
    await clearQueuedRedemptionsForIdentity(identity);
    await offlineHooks.clear?.(identity);
  },
});

export async function startSession(address: string) {
  return session.authenticate(address);
}

export function signOutSession(): Promise<void> {
  return session.signOut();
}

export function getSessionState(): SessionState {
  return session.getState();
}

export function subscribeSession(listener: (state: SessionState) => void): () => void {
  return session.subscribe(listener);
}

/** Mirrors api/src/db/../stellar/client.ts's Commitment (via server.ts's
 * serializeCommitment) -- every bigint on the chain type comes back as a
 * string over HTTP, since JSON can't carry bigint. Includes the PRD §7
 * shortfall/grade fields buyer-app/coop-pwa's copy of this interface
 * doesn't need for their own UI, but this app does: confirming delivery
 * means reading contracted_quantity and grade_price_bps to build the form,
 * and displaying delivered_quantity/grade_index/settlement_bps once
 * confirm_delivery has already run. */
export interface CommitmentDetail {
  status: string;
  buyer: string;
  cooperative: string;
  warehouse_operator: string;
  token: string;
  total_amount: string;
  advance1_bps: number;
  advance2_bps: number;
  claim_window_secs: string;
  remainder_window_secs: string;
  created_at: string;
  delivery_deadline: string;
  advance1_deadline: string;
  advance1_claimed: boolean;
  advance1_expired: boolean;
  advance2_deadline: string;
  advance2_claimed: boolean;
  advance2_expired: boolean;
  remainder_deadline: string;
  remainder_funded: boolean;
  contracted_quantity: number;
  grade_price_bps: number[];
  delivered_quantity: number;
  grade_index: number;
  settlement_bps: number;
  fx_resolved: boolean;
  fx_adjusted_total: string;
  fx_shortfall_amount: string;
  fx_shortfall_funded: boolean;
  fx_shortfall_deadline: string;
  dispute_pre_status: string;
  dispute_deadline: string;
}

/** Mirrors api/src/db/commitments.ts's CommitmentRow — the Postgres cache. */
export interface CommitmentSummary {
  id: string;
  contract_id: string;
  buyer_address: string;
  cooperative_address: string;
  warehouse_address: string;
  token_address: string;
  total_amount: string;
  advance1_bps: number;
  advance2_bps: number;
  claim_window_secs: string;
  status: string;
  created_at: string;
  updated_at: string;
}

/**
 * A non-ok API response. `message` is the human-readable reason only (what
 * components show); the request path and raw response body stay on the
 * object for debugging but are never part of the message.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly path: string;
  readonly body: string;
  /** The contract error code (e.g. "Error(Contract, #23)") when the API message carries one. */
  readonly contractError?: string;
  /** Seconds from a 429's Retry-After header, when present. */
  readonly retryAfterSecs?: number;

  constructor(path: string, status: number, body: string, message: string, extra: { contractError?: string; retryAfterSecs?: number } = {}) {
    super(message);
    this.name = "ApiError";
    this.path = path;
    this.status = status;
    this.body = body;
    this.contractError = extra.contractError;
    this.retryAfterSecs = extra.retryAfterSecs;
  }
}

/** Builds an ApiError from a non-ok response: prefers the API's `message`, falls back to `error` (older handlers), then to the status text. */
async function toApiError(path: string, res: Response): Promise<ApiError> {
  const body = await res.text();
  let message = "";
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object") {
      const { message: m, error: e } = parsed as { message?: unknown; error?: unknown };
      if (typeof m === "string" && m) message = m;
      else if (typeof e === "string" && e) message = e;
    }
  } catch {
    // Non-JSON body: fall through to the status text.
  }
  let retryAfterSecs: number | undefined;
  if (res.status === 429) {
    const n = Number(res.headers?.get("Retry-After"));
    if (Number.isFinite(n) && n > 0) retryAfterSecs = Math.ceil(n);
    message = retryAfterSecs !== undefined ? `Too many requests, try again in ${retryAfterSecs} s` : "Too many requests, try again shortly";
  }
  if (!message) message = res.statusText || `Request failed (${res.status})`;
  const contractError = /Error\(Contract, #\d+\)/.exec(message)?.[0];
  return new ApiError(path, res.status, body, message, { contractError, retryAfterSecs });
}

// Retry policy: only a transport failure (fetch rejecting) is ever retried,
// never a server rejection, and only for calls that are safe to replay.
// GETs always are. A POST is retried only when the call opts in with
// `{ retry: true }`, which is reserved for building unsigned XDR (no side
// effects). A transport failure can land *after* the request reached the
// API (e.g. a mobile connection dropping during the 30 s submit poll), so
// `/commitments/deploy` (would deploy a second, orphaned contract),
// `/transactions/submit` (re-sends a possibly in-flight transaction) and the
// propose/sign calls (can race themselves) are never retried.
async function get<T>(path: string): Promise<T> {
  let res: Response;
  try {
    res = await withRetry(() => session.authorizedFetch(`${API_URL}${path}`));
  } catch (err) {
    if (err instanceof TypeError) throw new OfflineRedemptionError(err.message, { cause: err });
    throw err;
  }
  if (!res.ok) {
    throw await toApiError(path, res);
  }
  return res.json() as Promise<T>;
}

async function post<T>(path: string, body: unknown, opts: { retry?: boolean } = {}): Promise<T> {
  const send = () =>
    session.authorizedFetch(`${API_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  let res: Response;
  try {
    res = opts.retry ? await withRetry(send) : await send();
  } catch (err) {
    if (err instanceof TypeError) throw new OfflineRedemptionError(err.message, { cause: err });
    throw err;
  }
  if (!res.ok) {
    throw await toApiError(path, res);
  }
  return res.json() as Promise<T>;
}

/** Live chain read — the source of truth. Also refreshes the API's cache as a side effect. */
export function getCommitment(contractId: string): Promise<CommitmentDetail> {
  return get<CommitmentDetail>(`/commitments/${encodeURIComponent(contractId)}`);
}

export function getAvailableActions(contractId: string, party: string): Promise<AvailableActionsResponse> {
  return get<AvailableActionsResponse>(
    `/commitments/${encodeURIComponent(contractId)}/available-actions?party=${encodeURIComponent(party)}`,
  );
}

/** Postgres-cached list — the only way to enumerate commitments, since the chain has no such query. */
export function listCommitments(page?: { limit: number; offset: number }): Promise<CommitmentSummary[]> {
  const query = page ? `?limit=${page.limit}&offset=${page.offset}` : "";
  return get<CommitmentSummary[]>(`/commitments${query}`);
}

/** Builds unsigned XDR for a no-argument lifecycle method. This app only
 * ever calls it with "mark_checkpoint" — the other no-arg methods belong
 * to the buyer/cooperative, not the warehouse operator. */
export function buildTx(contractId: string, method: string, sourcePublicKey: string): Promise<{ xdr: string }> {
  return post<{ xdr: string }>(`/commitments/${encodeURIComponent(contractId)}/tx/${method}`, { sourcePublicKey }, { retry: true });
}

/** Builds unsigned `confirm_delivery` XDR. Single-signer (warehouse_operator
 * only, per lib.rs's require_auth) — no multi-party staging needed, unlike
 * cancel/reassign_buyer. Has its own route rather than the generic no-arg
 * one because it takes arguments (PRD §7 shortfall/grade adjustment). */
export function buildConfirmDeliveryTx(
  contractId: string,
  deliveredQuantity: number,
  gradeIndex: number,
  sourcePublicKey: string,
  lotId?: string,
): Promise<{ xdr: string }> {
  return post<{ xdr: string }>(`/commitments/${encodeURIComponent(contractId)}/tx/confirm-delivery`, {
    deliveredQuantity,
    gradeIndex,
    sourcePublicKey,
    ...(lotId ? { lotId } : {}),
  }, { retry: true });
}

/** Mirrors api/src/lots.ts's SerializedLot. */
export interface Lot {
  id: string;
  lotId: string;
  crop: string;
  gradeIndex: number;
  weightKg: number;
  moisturePct: number | null;
  bagCount: number;
  bagWeightsKg: number[];
  warehouseAddress: string | null;
  contractId: string | null;
  boundContractId: string | null;
  photoHashes: string[];
  photos: Array<{
    sha256: string;
    fileName: string;
    mediaType: string;
    sizeBytes: number;
    exifStripped: boolean;
  }>;
  createdAt: string;
}

export interface LotIntakeRequest {
  idempotencyKey: string;
  lotId?: string;
  crop: string;
  gradeIndex: number;
  moisturePct?: number | null;
  bagWeightsKg?: number[];
  batchWeightKg?: number;
  bagCount?: number;
  weightKg?: number;
  warehouseAddress?: string | null;
  contractId?: string | null;
  photos?: Array<{ fileName: string; mediaType: string; contentBase64: string; retainExif?: boolean }>;
}

/** Creates one intake lot; replaying the same idempotencyKey returns the same lot. */
export function createLot(intake: LotIntakeRequest): Promise<Lot> {
  return post<Lot>("/v1/lots", intake);
}

/** Lists recorded lots, optionally filtered by commitment or warehouse. */
export function listLots(filters: {
  contractId?: string;
  warehouseAddress?: string;
  unbound?: boolean;
  crop?: string;
} = {}): Promise<Lot[]> {
  const params = new URLSearchParams();
  if (filters.contractId) params.set("contractId", filters.contractId);
  if (filters.warehouseAddress) params.set("warehouseAddress", filters.warehouseAddress);
  if (filters.unbound) params.set("unbound", "true");
  if (filters.crop) params.set("crop", filters.crop);
  const query = params.toString();
  return get<Lot[]>(`/v1/lots${query ? `?${query}` : ""}`);
}

/** Reads one lot by its lot ID (used by the QR scan-to-open flow). */
export function getLot(lotId: string): Promise<Lot> {
  return get<Lot>(`/v1/lots/${encodeURIComponent(lotId)}`);
}

/** Builds unsigned `flag_dispute` XDR. `flagger` must be the commitment's buyer, cooperative, or warehouse operator (enforced on-chain) — single-signer, so unlike resolve_dispute this needs no multi-party staging. */
export function buildFlagDisputeTx(contractId: string, flagger: string, sourcePublicKey: string): Promise<{ xdr: string }> {
  return post<{ xdr: string }>(`/commitments/${encodeURIComponent(contractId)}/tx/flag-dispute`, { flagger, sourcePublicKey }, { retry: true });
}

export interface Redemption {
  id: string;
  voucher_id: string;
  supplier_id: string;
  goods_description: string;
  status: "redeemed" | "paid" | "conflict";
  redeemed_at: string;
  tx_hash: string | null;
  paid_at: string | null;
  value?: string;
}

export function redeemVoucher(supplierId: string, code: string, goodsDescription: string, deviceId?: string): Promise<Redemption> {
  return post(`/suppliers/${encodeURIComponent(supplierId)}/redemptions`, {
    code,
    goodsDescription,
    deviceId,
  });
}

export function listSupplierRedemptions(supplierId: string): Promise<Redemption[]> {
  return get(`/suppliers/${encodeURIComponent(supplierId)}/redemptions`);
}

export function buildSupplierPayment(supplierId: string, redemptionIds: string[], sourcePublicKey: string): Promise<{ paymentId: string; amount: string; xdr: string }> {
  return post(`/suppliers/${encodeURIComponent(supplierId)}/payments/build`, {
    redemptionIds,
    sourcePublicKey,
  }, { retry: false });
}

export interface SubmitResult {
  status: "SUCCESS" | "FAILED";
  hash: string;
}

/** Submits a signed envelope. `refreshContractId` also refreshes the API's Postgres cache; `completeProposalId` marks a staged resolve-dispute proposal finished. */
export function submitTx(
  signedXdr: string,
  refreshContractId?: string,
  completeProposalId?: string,
  supplierPaymentId?: string,
  voucherRedemptionIds?: string[],
): Promise<SubmitResult> {
  return post<SubmitResult>("/transactions/submit", {
    xdr: signedXdr,
    refreshContractId,
    completeProposalId,
    supplierPaymentId,
    voucherRedemptionIds,
  });
}

/** Mirrors api/src/server.ts's serializeProposal — the staged multi-party propose/sign/finalize flow's public shape. This app only ever proposes/signs `resolve_dispute` (`cancel`/`reassign_buyer` belong to the buyer/cooperative), but the type covers all three since `signMultisigProposal`'s response is method-agnostic regardless of which one created the proposal. */
export interface MultisigProposal {
  id: string;
  contract_id: string;
  method: "cancel" | "reassign_buyer" | "resolve_dispute";
  proposer_address: string;
  status: "pending" | "ready" | "completed";
  pending_entries: { address: string; entry_xdr: string }[];
  ready_xdr: string | null;
}

/** The active proposed dispute resolution for a commitment, if any. */
export function getResolveDisputeProposal(contractId: string): Promise<{ proposal: MultisigProposal | null }> {
  return get<{ proposal: MultisigProposal | null }>(
    `/commitments/${encodeURIComponent(contractId)}/tx/resolve-dispute/propose`,
  );
}

/** Proposes resolving a dispute, or idempotently returns the already-active proposal. Any of buyer/cooperative/warehouse operator may propose — resolve_dispute itself needs all three parties' auth regardless of who initiates. */
export function proposeResolveDispute(contractId: string, proposerPublicKey: string): Promise<MultisigProposal> {
  return post<MultisigProposal>(`/commitments/${encodeURIComponent(contractId)}/tx/resolve-dispute/propose`, {
    proposerPublicKey,
  });
}

/** Records one party's signed auth entry against a proposal — method-agnostic, since a proposal ID is already unique. Once every pending entry is signed, the response's status flips to "ready". */
export function signMultisigProposal(
  contractId: string,
  proposalId: string,
  signerPublicKey: string,
  signedEntryXdr: string,
): Promise<MultisigProposal> {
  return post<MultisigProposal>(`/commitments/${encodeURIComponent(contractId)}/tx/propose/${proposalId}/sign`, {
    signerPublicKey,
    signedEntryXdr,
  });
}

/**
 * Rebuilds a ready proposal's final XDR at finalize time. The stored `ready_xdr`
 * was built when the last signer posted, with a 300 s time bound and a snapshot
 * of the proposer's sequence number, so it can be stale by the time the
 * proposer clicks Finalize. The freshly built envelope reuses the signed auth
 * entries and simulation footprint, so no signature is invalidated.
 */
export function refreshReadyProposalXdr(contractId: string, proposalId: string): Promise<{ xdr: string }> {
  return post<{ xdr: string }>(
    `/commitments/${encodeURIComponent(contractId)}/tx/propose/${encodeURIComponent(proposalId)}/refresh-ready`,
    {},
  );
}


/** Mirrors api/src/lotCertificates.ts's LotCertificateRecord (#538). */
export interface LotCertificateRecord {
  certificateId: string;
  lotId: string;
  crop: string;
  gradeIndex: number;
  weightKg: number;
  moisturePct: number | null;
  inspector: string;
  issuedAt: string;
  dataHash: string;
  pdfSha256: string;
}

export interface CertificateVerification {
  valid: boolean;
  certificateId: string | null;
  hashMatches: boolean;
  pdfIntegrityMatches: boolean | null;
  hash: string | null;
  reason?: string;
  record?: LotCertificateRecord;
}

/** Generates (or returns the existing) quality certificate for an intake lot. */
export function createLotCertificate(lotId: string, inspector: string): Promise<LotCertificateRecord> {
  return post<LotCertificateRecord>(`/v1/lots/${encodeURIComponent(lotId)}/certificate`, { inspector });
}

export function getLotCertificate(lotId: string): Promise<LotCertificateRecord> {
  return get<LotCertificateRecord>(`/v1/lots/${encodeURIComponent(lotId)}/certificate`);
}

/** Fetches the issued PDF bytes; `pdfSha256` is checked by the public verify endpoint. */
export async function downloadLotCertificatePdf(lotId: string): Promise<Blob> {
  const res = await fetch(`${API_URL}/v1/lots/${encodeURIComponent(lotId)}/certificate.pdf`);
  if (!res.ok) throw await toApiError(`/v1/lots/${encodeURIComponent(lotId)}/certificate.pdf`, res);
  return res.blob();
}

/** Public verification: paste/scan a certificate id, or submit PDF bytes as base64. */
export function verifyQualityCertificate(input: {
  certificateId?: string;
  fileBase64?: string;
  hash?: string;
}): Promise<CertificateVerification> {
  return post<CertificateVerification>("/v1/lots/certificates/verify", input);
}

// ---- Web Push subscriptions and preferences (issue #624) ----

export const PUSH_EVENTS = [
  "delivery_confirmed",
  "settlement_complete",
  "advance_released",
  "dispute_flagged",
  "dispute_resolved",
  "over_delivery_offer",
] as const;
export type PushEvent = (typeof PUSH_EVENTS)[number];
export type PushPreferences = Record<PushEvent, boolean>;

export function getPushPublicKey(): Promise<{ publicKey: string | null }> {
  return get<{ publicKey: string | null }>("/push/public-key");
}

export function savePushSubscription(
  party: string,
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
): Promise<{ ok: boolean }> {
  return post<{ ok: boolean }>("/push/subscriptions", { party, subscription });
}

export function removePushSubscription(party: string, endpoint: string): Promise<{ ok: boolean; removed: boolean }> {
  const res = session.authorizedFetch(`${API_URL}/push/subscriptions`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ party, endpoint }),
  });
  return res.then(async (r) => {
    if (!r.ok) throw await toApiError("/push/subscriptions", r);
    return r.json() as Promise<{ ok: boolean; removed: boolean }>;
  });
}

export function getPushPreferences(party: string): Promise<{ preferences: PushPreferences }> {
  return get<{ preferences: PushPreferences }>(`/push/preferences?party=${encodeURIComponent(party)}`);
}

export async function updatePushPreferences(
  party: string,
  preferences: Partial<PushPreferences>,
): Promise<{ preferences: PushPreferences }> {
  const res = await session.authorizedFetch(`${API_URL}/push/preferences`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ party, preferences }),
  });
  if (!res.ok) throw await toApiError("/push/preferences", res);
  return res.json() as Promise<{ preferences: PushPreferences }>;
}

export interface SupplierConcentrationEntry {
  supplierId: string;
  supplierName: string;
  redemptionCount: number;
  redemptionValue: string;
  shareOfRedemptions: number;
  shareOfRedeemedValue: number;
}

/** Aggregate voucher programme metrics (#530), no PII. */
export interface VoucherMetrics {
  generatedAt: string;
  issuedCount: number;
  issuedValue: string;
  redeemedCount: number;
  redeemedValue: string;
  expiredCount: number;
  expiredValue: string;
  voidCount: number;
  voidValue: string;
  redemptionRate: number;
  redemptionRateByValue: number;
  timeToRedeem: {
    sampleSize: number;
    averageHours: number | null;
    averageDays: number | null;
    medianHours: number | null;
  };
  leakage: {
    expiredCount: number;
    expiredValue: string;
    expiredRate: number;
    expiredValueRate: number;
    voidCount: number;
    voidValue: string;
    voidRate: number;
    returnedValue: string;
    returnedValueRate: number;
  };
  supplierConcentration: {
    supplierCount: number;
    redemptionCount: number;
    topSupplierShare: number;
    topSupplierValueShare: number;
    hhi: number;
    hhiByValue: number;
    topSuppliers: SupplierConcentrationEntry[];
  };
}

export function getVoucherMetrics(): Promise<VoucherMetrics> {
  return get<VoucherMetrics>("/v1/metrics/vouchers");
}
