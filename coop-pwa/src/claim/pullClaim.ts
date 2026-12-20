/**
 * Pull-based member self-service claim domain logic and API client (#627).
 *
 * Flow:
 * 1. Verify member identity via phone OTP (`startPhoneVerification` -> `confirmPhoneVerification`).
 * 2. Fetch the member's entitlement and Merkle inclusion proof (`fetchPullClaimProof`).
 * 3. Submit a fee-sponsored claim to a Stellar wallet or via SDP (`submitSponsoredPullClaim`),
 *    rejecting double claims with a clear typed error.
 */

export type PullClaimDestination = "wallet" | "sdp";

export interface PullClaimProof {
  claimId: string;
  contractId: string;
  memberIndex: number;
  amount: string;
  tranche: "advance1" | "advance2" | "remainder";
  merkleRoot: string;
  leafHash: string;
  proof: string[];
  claimed: boolean;
  claimedAt?: string | null;
  txHash?: string | null;
  feeSponsored: boolean;
  sponsorAddress?: string | null;
}

export interface PhoneVerificationStartResult {
  challengeId: string;
  expiresInSecs: number;
}

export interface PhoneVerificationConfirmResult {
  verificationToken: string;
  phone: string;
  contractId?: string;
}

export interface PullClaimSubmissionResult {
  claimId: string;
  txHash: string;
  status: "claimed";
  amount: string;
  destinationType: PullClaimDestination;
  walletAddress?: string | null;
  feeSponsored: boolean;
}

export type PullClaimErrorCode =
  | "ALREADY_CLAIMED"
  | "INVALID_OTP"
  | "INVALID_PROOF"
  | "HTTP_ERROR";

export class PullClaimError extends Error {
  public readonly code: PullClaimErrorCode;
  public readonly status: number;

  constructor(code: PullClaimErrorCode, message: string, status = 400) {
    super(message);
    this.name = "PullClaimError";
    this.code = code;
    this.status = status;
  }
}

const HEX_HASH_RE = /^[0-9a-f]{64}$/i;
const STELLAR_PUBKEY_RE = /^G[A-Z2-7]{55}$/;

export function normalizePhoneNumber(raw: string): string {
  const cleaned = raw.replace(/[\s()-]/g, "").trim();
  if (!cleaned) return "";
  return cleaned.startsWith("+") ? cleaned : `+${cleaned}`;
}

export function isValidPhoneNumber(raw: string): boolean {
  const normalized = normalizePhoneNumber(raw);
  return /^\+[1-9]\d{6,14}$/.test(normalized);
}

export function isValidStellarPublicKey(address: string): boolean {
  return STELLAR_PUBKEY_RE.test(address.trim());
}

export function verifyMerkleProofStructure(
  proof: PullClaimProof,
): { valid: boolean; reason: string | null } {
  if (!proof.claimId || !proof.contractId) {
    return { valid: false, reason: "Missing claim or contract identifier." };
  }
  if (!Number.isInteger(proof.memberIndex) || proof.memberIndex < 0) {
    return { valid: false, reason: "Invalid member index in Merkle proof." };
  }
  try {
    if (BigInt(proof.amount) <= 0n) {
      return { valid: false, reason: "Claimable amount must be positive." };
    }
  } catch {
    return { valid: false, reason: "Invalid claimable amount." };
  }
  if (!HEX_HASH_RE.test(proof.merkleRoot)) {
    return { valid: false, reason: "Invalid Merkle root hash." };
  }
  if (!HEX_HASH_RE.test(proof.leafHash)) {
    return { valid: false, reason: "Invalid Merkle leaf hash." };
  }
  if (!Array.isArray(proof.proof) || proof.proof.some((h) => !HEX_HASH_RE.test(h))) {
    return { valid: false, reason: "Merkle proof contains malformed sibling hashes." };
  }
  return { valid: true, reason: null };
}

export function isDoubleClaimError(
  status: number,
  body: { code?: string; error?: string; message?: string } | null,
): boolean {
  if (status === 409) return true;
  const code = (body?.code ?? body?.error ?? "").toUpperCase();
  if (code === "ALREADY_CLAIMED" || code === "DOUBLE_CLAIM") return true;
  const msg = (body?.message ?? body?.error ?? "").toLowerCase();
  return msg.includes("already claimed") || msg.includes("double claim");
}

async function parseErrorBody(
  res: Response,
): Promise<{ code?: string; error?: string; message?: string } | null> {
  try {
    return (await res.json()) as { code?: string; error?: string; message?: string };
  } catch {
    return null;
  }
}

export async function startPhoneVerification(
  apiBaseUrl: string,
  phone: string,
  contractId?: string,
): Promise<PhoneVerificationStartResult> {
  const res = await fetch(`${apiBaseUrl}/payouts/pull-claims/verify/start`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      phone: normalizePhoneNumber(phone),
      ...(contractId?.trim() ? { contractId: contractId.trim() } : {}),
    }),
  });
  if (!res.ok) {
    const body = await parseErrorBody(res);
    throw new PullClaimError(
      "HTTP_ERROR",
      body?.message ?? body?.error ?? "Could not send verification code.",
      res.status,
    );
  }
  return (await res.json()) as PhoneVerificationStartResult;
}

export async function confirmPhoneVerification(
  apiBaseUrl: string,
  challengeId: string,
  phone: string,
  code: string,
): Promise<PhoneVerificationConfirmResult> {
  const res = await fetch(`${apiBaseUrl}/payouts/pull-claims/verify/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      challengeId,
      phone: normalizePhoneNumber(phone),
      code: code.trim(),
    }),
  });
  if (!res.ok) {
    const body = await parseErrorBody(res);
    throw new PullClaimError(
      res.status === 400 || res.status === 401 ? "INVALID_OTP" : "HTTP_ERROR",
      body?.message ?? body?.error ?? "Verification code is invalid or expired.",
      res.status,
    );
  }
  return (await res.json()) as PhoneVerificationConfirmResult;
}

export async function fetchPullClaimProof(
  apiBaseUrl: string,
  verificationToken: string,
  contractId?: string,
): Promise<PullClaimProof> {
  const qs = contractId?.trim() ? `?contractId=${encodeURIComponent(contractId.trim())}` : "";
  const res = await fetch(`${apiBaseUrl}/payouts/pull-claims/proof${qs}`, {
    headers: { authorization: `Bearer ${verificationToken}` },
  });
  if (!res.ok) {
    const body = await parseErrorBody(res);
    if (isDoubleClaimError(res.status, body)) {
      throw new PullClaimError(
        "ALREADY_CLAIMED",
        body?.message ?? "This payout has already been claimed.",
        res.status,
      );
    }
    throw new PullClaimError(
      "HTTP_ERROR",
      body?.message ?? body?.error ?? "Could not fetch your Merkle claim proof.",
      res.status,
    );
  }
  const data = (await res.json()) as { proof: PullClaimProof } | PullClaimProof;
  return "proof" in data && typeof data.proof === "object" && !Array.isArray(data.proof)
    ? data.proof
    : (data as PullClaimProof);
}

export async function submitSponsoredPullClaim(
  apiBaseUrl: string,
  verificationToken: string,
  input: {
    proof: PullClaimProof;
    destinationType: PullClaimDestination;
    walletAddress?: string;
  },
): Promise<PullClaimSubmissionResult> {
  const check = verifyMerkleProofStructure(input.proof);
  if (!check.valid) {
    throw new PullClaimError("INVALID_PROOF", check.reason ?? "Invalid Merkle proof.", 400);
  }
  if (input.proof.claimed) {
    throw new PullClaimError(
      "ALREADY_CLAIMED",
      "This payout has already been claimed.",
      409,
    );
  }

  const res = await fetch(`${apiBaseUrl}/payouts/pull-claims/submit`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${verificationToken}`,
    },
    body: JSON.stringify({
      claimId: input.proof.claimId,
      contractId: input.proof.contractId,
      memberIndex: input.proof.memberIndex,
      amount: input.proof.amount,
      leafHash: input.proof.leafHash,
      proof: input.proof.proof,
      destinationType: input.destinationType,
      ...(input.destinationType === "wallet"
        ? { walletAddress: input.walletAddress?.trim() }
        : {}),
      sponsoredFee: true,
    }),
  });

  if (!res.ok) {
    const body = await parseErrorBody(res);
    if (isDoubleClaimError(res.status, body)) {
      throw new PullClaimError(
        "ALREADY_CLAIMED",
        body?.message ?? "This payout has already been claimed.",
        res.status,
      );
    }
    throw new PullClaimError(
      "HTTP_ERROR",
      body?.message ?? body?.error ?? "Could not submit your claim.",
      res.status,
    );
  }

  return (await res.json()) as PullClaimSubmissionResult;
}
