import type { AvailableActionsResponse } from "./availableActions";
import { withRetry } from "./retry";
import { OfflineError, setOfflineIdentity as setClaimOfflineIdentity } from "./offlineQueue";
import { clearQueuedClaimsForIdentity } from "./offlineQueue";
import { setOfflineIdentity as setSignedActionOfflineIdentity, clearQueuedSignedActionsForIdentity } from "./signedActionQueue";
import { createSessionClient, isSessionExpiredError, SessionExpiredError, type SessionState } from "../../packages/session/src/index";
import type { BreakClauseTerms } from "../../packages/core/src/breakClause";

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
    offlineHooks.setIdentity?.(identity);
    // Default tagging for both coop offline queues; a sign-out clears the
    // items queued under that wallet identity (#508).
    setClaimOfflineIdentity(identity);
    setSignedActionOfflineIdentity(identity);
  },
  onSignOut: async (identity) => {
    await Promise.all([clearQueuedClaimsForIdentity(identity), clearQueuedSignedActionsForIdentity(identity)]);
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

/** Mirrors api/src/server.ts's serializeCommitment — every bigint on the
 * chain type comes back as a string over HTTP, since JSON can't carry
 * bigint. Includes every field the contract's Commitment struct carries,
 * not just the ones this app's UI has needed so far — warehouse-app's
 * README flagged this copy (and buyer-app's) as having drifted behind
 * the contract's actual shape; kept in sync here rather than adding to
 * that gap now that DisputeSection needs status/dispute fields this
 * interface never had. */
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
// `fetch` rejecting means no HTTP response at all. Wrapping exactly that
// (and nothing else) in OfflineError is what lets the offline claim queue
// tell "no network" apart from an unrelated TypeError elsewhere.
async function request(url: string, init: RequestInit | undefined, retry: boolean): Promise<Response> {
  const send = () => (init ? session.authorizedFetch(url, init) : session.authorizedFetch(url));
  try {
    return await (retry ? withRetry(send) : send());
  } catch (err) {
    if (err instanceof TypeError) {
      throw new OfflineError(err.message, { cause: err });
    }
    throw err;
  }
}

async function get<T>(path: string): Promise<T> {
  const res = await request(`${API_URL}${path}`, undefined, true);
  if (!res.ok) {
    throw await toApiError(path, res);
  }
  return res.json() as Promise<T>;
}

async function post<T>(path: string, body: unknown, opts: { retry?: boolean } = {}): Promise<T> {
  const res = await request(
    `${API_URL}${path}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    opts.retry === true,
  );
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
export function listCommitments(
  { limit = 20, offset = 0 }: { limit?: number; offset?: number } = {},
): Promise<CommitmentSummary[]> {
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  return get<CommitmentSummary[]>(`/commitments?${query}`);
}

export interface RecoveryGuardian {
  guardianAddress: string;
  phoneNumber: string | null;
}

export interface RecoveryRequest {
  id: string;
  cooperativeAddress: string;
  currentLeadAddress: string;
  replacementLeadAddress: string | null;
  requestedByProfile: string | null;
  quorum: number;
  timelockUntil: string;
  status: "pending" | "vetoed" | "ready" | "completed" | "expired";
  approvalCount: number;
  vetoCount: number;
  guardians: RecoveryGuardian[];
  approvals: Array<{ guardianAddress: string; action: "approve" | "veto"; createdAt: string }>;
}

export interface StartRecoveryInput {
  cooperativeAddress: string;
  currentLeadAddress: string;
  replacementLeadAddress?: string;
  requestedByProfile?: string;
  requesterPhone?: string;
  guardians: RecoveryGuardian[];
  quorum: number;
  timelockSeconds?: number;
  finalXdr?: string;
}

export function startRecovery(input: StartRecoveryInput): Promise<RecoveryRequest> {
  return post<RecoveryRequest>("/recovery-requests", input);
}

export function getRecoveryStatus(id: string): Promise<RecoveryRequest> {
  return get<RecoveryRequest>(`/recovery-requests/${encodeURIComponent(id)}`);
}

export function approveRecovery(id: string, guardianAddress: string, profileId?: string): Promise<RecoveryRequest> {
  return post<RecoveryRequest>(`/recovery-requests/${encodeURIComponent(id)}/approve`, { guardianAddress, profileId });
}

export function vetoRecovery(id: string, guardianAddress: string, profileId?: string, reason?: string): Promise<RecoveryRequest> {
  return post<RecoveryRequest>(`/recovery-requests/${encodeURIComponent(id)}/veto`, { guardianAddress, profileId, reason });
}

/** Builds unsigned XDR for a no-argument lifecycle method (e.g. `claim_advance_1`). The caller's wallet signs it next. */
export function buildTx(contractId: string, method: string, sourcePublicKey: string): Promise<{ xdr: string }> {
  return post<{ xdr: string }>(`/commitments/${encodeURIComponent(contractId)}/tx/${method}`, { sourcePublicKey }, { retry: true });
}

/** Builds unsigned `flag_dispute` XDR. `flagger` must be the commitment's buyer, cooperative, or warehouse operator (enforced on-chain) — single-signer, so unlike resolve_dispute this needs no multi-party staging. */
export function buildFlagDisputeTx(contractId: string, flagger: string, sourcePublicKey: string): Promise<{ xdr: string }> {
  return post<{ xdr: string }>(`/commitments/${encodeURIComponent(contractId)}/tx/flag-dispute`, { flagger, sourcePublicKey }, { retry: true });
}

export interface VoucherElection {
  id: string;
  contract_id: string;
  tranche: number;
  voucher_bps: number;
  category_splits: { category: string; bps: number }[];
  locked_at: string | null;
  created_at: string;
  updated_at: string;
}

export function getVoucherElection(contractId: string, tranche: 1 | 2): Promise<{ election: VoucherElection | null }> {
  return get(`/commitments/${encodeURIComponent(contractId)}/voucher-election/${tranche}`);
}

export function setVoucherElection(
  contractId: string,
  tranche: 1 | 2,
  voucherBps: number,
  categorySplits: { category: string; bps: number }[],
): Promise<VoucherElection> {
  return post(`/commitments/${encodeURIComponent(contractId)}/voucher-election/${tranche}`, {
    voucherBps,
    categorySplits,
  });
}

export interface SubmitResult {
  status: "SUCCESS" | "FAILED" | "PENDING";
  hash: string;
}

/** The follow-up a PENDING submit requires. The API applies the deferred
 * cache/proposal side effects on the first successful observation, so
 * polling here is what makes the UI match the chain. */
export function getTransactionStatus(hash: string): Promise<SubmitResult> {
  return get<SubmitResult>(`/transactions/${encodeURIComponent(hash)}`);
}

/**
 * Polls a PENDING transaction to a terminal state. Bounded so a hash that
 * never resolves surfaces an actionable message instead of leaving the
 * action stuck in "Claiming…" forever. Interval/attempts are injectable for
 * tests; production uses the API's own ~30 s confirmation window as a guide.
 */
export async function waitForTransaction(
  hash: string,
  {
    attempts = 20,
    intervalMs = 1_500,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: { attempts?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<SubmitResult> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await getTransactionStatus(hash);
    if (result.status !== "PENDING") return result;
    if (attempt < attempts - 1) await sleep(intervalMs);
  }
  throw new Error(`Transaction ${hash} is still pending — check its status again shortly`);
}

/** Turns a terminal-or-pending submit answer into a single success check for
 * callers that must not refresh chain state until the write is confirmed. */
export function assertSubmitted(result: SubmitResult): void {
  if (result.status === "PENDING") {
    throw new Error(`Transaction ${result.hash} is still pending — check its status again shortly`);
  }
  if (result.status === "FAILED") {
    throw new Error(`Transaction ${result.hash} failed on chain`);
  }
}

/** Submits a signed envelope. `refreshContractId` also refreshes the API's Postgres cache; `completeProposalId` marks a staged cancellation proposal finished; `allocationContractId`/`allocationMembers` persists a staged allocation ledger's phone numbers now that `set_allocation` is confirmed on-chain. */
export function submitTx(
  signedXdr: string,
  refreshContractId?: string,
  completeProposalId?: string,
  allocationContractId?: string,
  allocationMembers?: StagedAllocationMember[],
): Promise<SubmitResult> {
  return post<SubmitResult>("/transactions/submit", {
    xdr: signedXdr,
    refreshContractId,
    completeProposalId,
    allocationContractId,
    allocationMembers,
  });
}

/** Mirrors api/src/db/allocationMembers.ts's StagedAllocationMember — returned unpersisted from `buildSetAllocationTx`; pass the same array back to `submitTx` to actually persist the phone-number mapping once `set_allocation` is confirmed on-chain. */
export interface StagedAllocationMember {
  phoneNumber: string;
  shareBps: number;
  payoutAddress?: string | null;
  salt: string;
  memberHash: string;
}

/** Mirrors api/src/server.ts's GET .../allocation response — on-chain only, never a phone number (this contract never stores one). */
export interface AllocationMember {
  memberHash: string;
  shareBps: number;
  payoutAddress?: string | null;
  hasPayoutRoute?: boolean;
}

/** Builds unsigned `set_allocation` XDR and stages (but doesn't yet persist) the phone-number mapping. Cooperative-gated on-chain; callable only pre-`lock`. */
export function buildSetAllocationTx(
  contractId: string,
  members: { phoneNumber: string; shareBps: number; payoutAddress?: string | null }[],
  sourcePublicKey: string,
): Promise<{ xdr: string; members: StagedAllocationMember[] }> {
  return post<{ xdr: string; members: StagedAllocationMember[] }>(
    `/commitments/${encodeURIComponent(contractId)}/tx/set-allocation`,
    { members, sourcePublicKey },
    { retry: true },
  );
}

/** Live on-chain read of the recorded allocation ledger. Throws (the contract's AllocationNotSet) if `set_allocation` has never run for this commitment — see `getAllocationLedger` for the "not set yet" case turned into a normal UI state instead of an error. */
function getAllocation(contractId: string): Promise<{ members: AllocationMember[] }> {
  return get<{ members: AllocationMember[] }>(`/commitments/${encodeURIComponent(contractId)}/allocation`);
}

/** `getAllocation`, with the contract's AllocationNotSet error turned into `null` — a real, expected state (no ledger recorded yet), not a failure. Any other error (bad contract ID, network failure) still propagates, since those genuinely aren't "not set yet." */
export async function getAllocationLedger(contractId: string): Promise<AllocationMember[] | null> {
  try {
    const { members } = await getAllocation(contractId);
    if (!Array.isArray(members)) {
      throw new Error(`Invalid allocation ledger response for ${contractId}: expected a members array`);
    }
    return members;
  } catch (err) {
    if (err instanceof Error && /AllocationNotSet|Error\(Contract, #23\)/.test(err.message)) {
      return null;
    }
    throw err;
  }
}

/** Mirrors api/src/server.ts's serializeProposal — the staged multi-party propose/sign/finalize flow's public shape, shared by `cancel` and `reassign_buyer`. */
export interface MultisigProposal {
  id: string;
  contract_id: string;
  method: "cancel" | "reassign_buyer" | "resolve_dispute" | "resolve_dispute_split";
  proposer_address: string;
  status: "pending" | "ready" | "completed";
  pending_entries: { address: string; entry_xdr: string }[];
  ready_xdr: string | null;
}

/** The active proposed cancellation for a commitment, if any — poll this to render "X wants to cancel, approve?" / "waiting" / "ready to finalize." */
export function getCancelProposal(contractId: string): Promise<{ proposal: MultisigProposal | null }> {
  return get<{ proposal: MultisigProposal | null }>(`/commitments/${encodeURIComponent(contractId)}/tx/cancel/propose`);
}

/** Proposes a cancellation, or idempotently returns the already-active one for this commitment. */
export function proposeCancel(contractId: string, proposerPublicKey: string): Promise<MultisigProposal> {
  return post<MultisigProposal>(`/commitments/${encodeURIComponent(contractId)}/tx/cancel/propose`, { proposerPublicKey });
}

/** The active proposed buyer reassignment for a commitment, if any. */
export function getReassignBuyerProposal(contractId: string): Promise<{ proposal: MultisigProposal | null }> {
  return get<{ proposal: MultisigProposal | null }>(`/commitments/${encodeURIComponent(contractId)}/tx/reassign-buyer/propose`);
}

/** Proposes reassigning the buyer position to `newBuyer`, or idempotently returns the already-active proposal. Only the commitment's *current* buyer may call this — the API rejects (403) anyone else. */
export function proposeReassignBuyer(contractId: string, proposerPublicKey: string, newBuyer: string): Promise<MultisigProposal> {
  return post<MultisigProposal>(`/commitments/${encodeURIComponent(contractId)}/tx/reassign-buyer/propose`, {
    proposerPublicKey,
    newBuyer,
  });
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

/** Records one party's signed auth entry against a proposal — method-agnostic, works for both `cancel` and `reassign_buyer` proposals, since a proposal ID is already unique. Once every pending entry is signed, the response's status flips to "ready". */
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
 * of the proposer's sequence number, so by the time the proposer actually
 * clicks Finalize it can already be expired or have a stale sequence. The
 * freshly built envelope reuses the signed auth entries and simulation
 * footprint, so no signature is invalidated.
 */
export function refreshReadyProposalXdr(contractId: string, proposalId: string): Promise<{ xdr: string }> {
  return post<{ xdr: string }>(
    `/commitments/${encodeURIComponent(contractId)}/tx/propose/${encodeURIComponent(proposalId)}/refresh-ready`,
    {},
  );
}

/** Mirrors GET /commitments/:contractId/oracle-config. `config` is null for a plain deal with no FX conversion. */
export interface OracleConfig {
  oracleContract: string;
  priceAsset: string;
  maxAgeSecs: string;
  denominatedAmount: string;
}

/** Live on-chain read of the commitment's oracle config (PRD §16.3 / §4.2 option (b)). */
export function getOracleConfig(contractId: string): Promise<{ config: OracleConfig | null }> {
  return get<{ config: OracleConfig | null }>(`/commitments/${encodeURIComponent(contractId)}/oracle-config`);
}

/**
 * A genuinely live Reflector quote, read through the contract on every
 * call (never cached by the API). Rejects when the quote is stale, missing,
 * or no oracle is configured; the API answers those as a 409 with the
 * contract's own error name.
 */
export function getOracleRate(contractId: string): Promise<{ price: string; timestamp: string }> {
  return get<{ price: string; timestamp: string }>(`/commitments/${encodeURIComponent(contractId)}/oracle-rate`);
}

/** Mirrors api/src/mediationRoutes.ts's serialized entry (issue #582). */
export interface MediationEntry {
  id: string;
  kind: "message" | "offer" | "system";
  author: string | null;
  /** Text, or for a system entry its event key: offer_accepted, offer_withdrawn or offer_superseded. */
  body: string;
  offerType: "resume" | "split" | null;
  cooperativeBps: number | null;
  status: "open" | "accepted" | "withdrawn" | "superseded" | null;
  acceptedBy: string | null;
  proposalId: string | null;
  offerId: string | null;
  createdAt: string;
}

export interface MediationThread {
  disputed: boolean;
  disputeDeadline: string | null;
  entries: MediationEntry[];
}

/** A signed write: see src/mediation.ts for the text that is signed. */
export interface SignedFields {
  issuedAt: number;
  signature: string;
}

export function getMediationThread(contractId: string): Promise<MediationThread> {
  return get<MediationThread>(`/commitments/${encodeURIComponent(contractId)}/mediation`);
}

export function postMediationMessage(contractId: string, authorPublicKey: string, body: string, signed: SignedFields) {
  return post<MediationEntry>(`/commitments/${encodeURIComponent(contractId)}/mediation/messages`, {
    authorPublicKey,
    body,
    ...signed,
  });
}

export function postMediationOffer(
  contractId: string,
  authorPublicKey: string,
  offer: { offerType: "resume" | "split"; cooperativeBps: number | null; body: string },
  signed: SignedFields,
) {
  return post<MediationEntry>(`/commitments/${encodeURIComponent(contractId)}/mediation/offers`, {
    authorPublicKey,
    offerType: offer.offerType,
    ...(offer.offerType === "split" ? { cooperativeBps: offer.cooperativeBps } : {}),
    body: offer.body,
    ...signed,
  });
}

export function acceptMediationOffer(contractId: string, offerId: string, accepterPublicKey: string, signed: SignedFields) {
  return post<{ offer: MediationEntry; proposal: unknown }>(
    `/commitments/${encodeURIComponent(contractId)}/mediation/offers/${encodeURIComponent(offerId)}/accept`,
    { accepterPublicKey, ...signed },
  );
}

export function withdrawMediationOffer(contractId: string, offerId: string, authorPublicKey: string, signed: SignedFields) {
  return post<MediationEntry>(
    `/commitments/${encodeURIComponent(contractId)}/mediation/offers/${encodeURIComponent(offerId)}/withdraw`,
    { authorPublicKey, ...signed },
  );
}

/** Mirrors the rows of GET /commitments/:contractId/payouts. */
export interface PayoutRow {
  id: string;
  tranche: "advance1" | "advance2" | "remainder";
  amount: string;
  status: "pending" | "paid" | "failed" | "unclaimed" | "reissued" | "returned" | "paid_cash";
  phone: string | null;
  needsPhoneCorrection: boolean;
  escalated: boolean;
  batchId?: string | null;
  batchStatus?: "pending_approval" | "approved" | "rejected" | null;
  txHash?: string | null;
  updatedAt: string;
}

/** A cooperative's signature over `HarvestLock:payouts:<contractId>:<timestamp>`. */
export interface PayoutSession {
  timestamp: string;
  signature: string;
}

async function payoutRequest<T>(path: string, payoutSession: PayoutSession, body?: object): Promise<T> {
  const res = await session.authorizedFetch(`${API_URL}${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "x-timestamp": payoutSession.timestamp,
      "x-signature": payoutSession.signature,
      ...(body && { "content-type": "application/json" }),
    },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    let message = `Request failed (${res.status})`;
    try {
      message = (JSON.parse(text) as { message?: string }).message ?? message;
    } catch {
      // A proxy error page is not JSON; the status is all there is to show.
    }
    throw new ApiError(path, res.status, text, message);
  }
  return res.json() as Promise<T>;
}

export async function listPayouts(contractId: string, session: PayoutSession): Promise<PayoutRow[]> {
  return (await payoutRequest<{ payouts: PayoutRow[] }>(`/commitments/${contractId}/payouts`, session)).payouts;
}

export function payoutAction(
  payoutId: string,
  action: "phone" | "resend" | "cash",
  session: PayoutSession,
  body: { phoneNumber?: string; reason?: string } = {},
): Promise<{ ok: true }> {
  return payoutRequest(`/payouts/${payoutId}/${action}`, session, body);
}

/** One cooperative signature approves a settlement batch before its payouts are released (#518). */
export function approvePayoutBatch(
  contractId: string,
  batchId: string,
  session: PayoutSession,
): Promise<{ ok: true }> {
  return payoutRequest(
    `/commitments/${encodeURIComponent(contractId)}/payout-batches/${encodeURIComponent(batchId)}/approve`,
    session,
    {},
  );
}
export interface RungSettings {
  contractId: string;
  transparencyRung: 1 | 2 | 3;
  coopMarginBps: number;
  rung2CoopConsented: boolean;
  rung2BuyerConsented: boolean;
  rung2CoopSignedAt?: string | null;
  rung2BuyerSignedAt?: string | null;
  rung2Active: boolean;
  totalMembers: number;
  membersWithRoutes: number;
  membersMissingRoutes: number;
}

export function getRungSettings(contractId: string): Promise<RungSettings> {
  return get<RungSettings>(`/commitments/${encodeURIComponent(contractId)}/rung-settings`);
}

export function consentRung2(
  contractId: string,
  signerPublicKey: string,
  role: "cooperative" | "buyer",
): Promise<RungSettings> {
  return post<RungSettings>(`/commitments/${encodeURIComponent(contractId)}/rung2/consent`, {
    signerPublicKey,
    role,
  });
}

/** Break clause (#628): the terms while the option exists, and the exit itself. */
export function getBreakClause(contractId: string): Promise<{ terms: BreakClauseTerms | null }> {
  return get<{ terms: BreakClauseTerms | null }>(`/commitments/${encodeURIComponent(contractId)}/break`);
}

/** Exercises the break clause; the API notifies the counterparty with the reason. */
export function exitBreakClause(
  contractId: string,
  body: { party: string; reason: string },
): Promise<{ status: string }> {
  return post<{ status: string }>(`/commitments/${encodeURIComponent(contractId)}/break`, body);
}
