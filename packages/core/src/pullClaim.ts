/** Pull-based member claims (#627): shared validation and error mapping. */

export type PullClaimErrorCode =
  | "already_claimed"
  | "invalid_proof"
  | "verification_failed"
  | "expired"
  | "unknown";

export interface PullClaimProof {
  /** Amount in stroops. */
  amount: string;
  index: number;
  /** Merkle proof, hex sibling hashes. */
  proof: string[];
  root: string;
}

/** Nigerian-style and international numbers: optional +, 8-15 digits. */
export function normalizePhone(input: string): string | null {
  const digits = input.replace(/[\s()-]/g, "");
  return /^\+?\d{8,15}$/.test(digits) ? digits : null;
}

export function isOneTimeCode(input: string): boolean {
  return /^\d{4,8}$/.test(input.trim());
}

export function isStellarAccount(input: string): boolean {
  return /^G[A-Z2-7]{55}$/.test(input.trim());
}

/** Structural check only; the contract verifies the proof against the root. */
export function isWellFormedProof(p: PullClaimProof): boolean {
  const hex = /^[0-9a-f]{64}$/i;
  return (
    /^\d+$/.test(p.amount) &&
    BigInt(p.amount) > 0n &&
    Number.isInteger(p.index) &&
    p.index >= 0 &&
    hex.test(p.root) &&
    Array.isArray(p.proof) &&
    p.proof.length <= 32 &&
    p.proof.every((h) => hex.test(h))
  );
}

export function pullClaimErrorCode(status: number, code?: string): PullClaimErrorCode {
  if (status === 409 || code === "already_claimed") return "already_claimed";
  if (code === "invalid_proof") return "invalid_proof";
  if (status === 401 || status === 403 || code === "verification_failed") return "verification_failed";
  if (status === 410 || code === "expired") return "expired";
  return "unknown";
}
