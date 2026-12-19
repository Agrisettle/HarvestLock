import { createHash } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { BadRequestError, ForbiddenError } from "./errors.js";

/**
 * Structured mediation before arbitration (issue #582).
 *
 * The API has no sessions yet (docs/identity-session-model.md is still a
 * design), so a thread can't trust a request's claimed author. Every
 * message, offer, acceptance and withdrawal therefore carries the author's
 * SEP-53 signed-message signature (Freighter's `signMessage`) over a
 * canonical text that names the contract, the action and its terms, plus
 * the time it was signed. The API verifies it against the claimed party
 * address and keeps both, so who wrote what stays checkable later.
 */

/** A signed request older (or further in the future) than this is refused, so a captured one can't be replayed later. */
export const SIGNATURE_MAX_AGE_SECS = 10 * 60;
export const MAX_BODY_CHARS = 2000;
const SEP53_PREFIX = "Stellar Signed Message:\n";

export type OfferType = "resume" | "split";

export type MediationAction =
  | { action: "message"; body: string }
  | { action: "offer"; offerType: OfferType; cooperativeBps: number | null; body: string }
  | { action: "accept"; offerId: string }
  | { action: "withdraw"; offerId: string };

/**
 * The exact text a party signs. Line-based and self-describing, so the
 * wallet's signing prompt shows the person what they are agreeing to.
 * Clients build the same text (see each app's `mediation.ts`); the tests
 * pin its shape.
 */
export function mediationMessage(contractId: string, issuedAt: number, a: MediationAction): string {
  const lines = ["HarvestLock mediation v1", `contract: ${contractId}`, `issued: ${issuedAt}`, `action: ${a.action}`];
  if (a.action === "offer") {
    lines.push(`offer: ${a.offerType}`);
    if (a.offerType === "split") lines.push(`cooperative_bps: ${a.cooperativeBps}`);
  }
  if (a.action === "accept" || a.action === "withdraw") lines.push(`offer_id: ${a.offerId}`);
  if (a.action === "message" || a.action === "offer") lines.push(`text: ${a.body}`);
  return lines.join("\n");
}

/** SEP-53: an ed25519 signature over SHA-256("Stellar Signed Message:\n" + message). */
export function verifySignedMessage(publicKey: string, message: string, signatureB64: string): boolean {
  if (!StrKey.isValidEd25519PublicKey(publicKey) || typeof signatureB64 !== "string") return false;
  const signature = Buffer.from(signatureB64, "base64");
  if (signature.length !== 64) return false;
  const digest = createHash("sha256").update(SEP53_PREFIX + message, "utf8").digest();
  try {
    return Keypair.fromPublicKey(publicKey).verify(digest, signature);
  } catch {
    return false;
  }
}

/** Signs as Freighter's `signMessage` does. Tests and scripts only; the API never holds a party's key. */
export function signMessageForTest(keypair: Keypair, message: string): string {
  const digest = createHash("sha256").update(SEP53_PREFIX + message, "utf8").digest();
  return Buffer.from(keypair.sign(digest)).toString("base64");
}

export function requireBody(body: unknown, field = "body"): string {
  if (typeof body !== "string" || body.trim().length === 0) throw new BadRequestError(`${field} must be non-empty text`);
  if (body.length > MAX_BODY_CHARS) throw new BadRequestError(`${field} must be at most ${MAX_BODY_CHARS} characters`);
  return body;
}

export function requireOfferTerms(offerType: unknown, cooperativeBps: unknown): { offerType: OfferType; cooperativeBps: number | null } {
  if (offerType === "resume") {
    if (cooperativeBps !== undefined && cooperativeBps !== null) {
      throw new BadRequestError("a resume offer takes no cooperativeBps");
    }
    return { offerType, cooperativeBps: null };
  }
  if (offerType === "split") {
    if (typeof cooperativeBps !== "number" || !Number.isInteger(cooperativeBps) || cooperativeBps < 0 || cooperativeBps > 10_000) {
      throw new BadRequestError("cooperativeBps must be a whole number from 0 to 10000 for a split offer");
    }
    return { offerType, cooperativeBps };
  }
  throw new BadRequestError(`offerType must be "resume" or "split", got ${String(offerType)}`);
}

/** Throws unless `signature` is `publicKey`'s signature over `message`, signed within the allowed window. */
export function requireSignedBy(
  publicKey: string,
  message: string,
  signature: unknown,
  issuedAt: unknown,
  nowSecs: number,
): void {
  if (typeof issuedAt !== "number" || !Number.isInteger(issuedAt)) {
    throw new BadRequestError("issuedAt must be a unix timestamp in whole seconds");
  }
  if (Math.abs(nowSecs - issuedAt) > SIGNATURE_MAX_AGE_SECS) {
    throw new BadRequestError(`signature is stale: issuedAt must be within ${SIGNATURE_MAX_AGE_SECS} seconds of now`);
  }
  if (typeof signature !== "string" || !verifySignedMessage(publicKey, message, signature)) {
    throw new ForbiddenError("signature does not verify for this address and message");
  }
}

export interface Parties {
  buyer: string;
  cooperative: string;
  warehouse_operator: string;
}

export function requireParty(address: string, parties: Parties, field: string): void {
  if (address !== parties.buyer && address !== parties.cooperative && address !== parties.warehouse_operator) {
    throw new ForbiddenError(`${field} must be the commitment's buyer, cooperative or warehouse operator`);
  }
}

/** The on-chain call an accepted offer stages, and who must sign it (the contract's own auth rules). */
export function resolutionFor(offerType: OfferType): { method: "resolve_dispute" | "resolve_dispute_split"; signers: (keyof Parties)[] } {
  return offerType === "resume"
    ? { method: "resolve_dispute", signers: ["buyer", "cooperative", "warehouse_operator"] }
    : { method: "resolve_dispute_split", signers: ["buyer", "cooperative"] };
}
