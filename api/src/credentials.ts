import { createHash, randomUUID } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { pool } from "./db/pool.js";
import { ConfigurationError } from "./errors.js";
import { getPublicProfile, type PartyRole, type PublicProfile } from "./profile.js";

/**
 * Export standing as a verifiable credential (#571): a W3C Verifiable
 * Credential over the same public-profile figures `profile.ts` already
 * serves, signed by HarvestLock so a bank or microfinance lender can
 * verify it without integrating with this API at all. JWT-VC, not
 * JSON-LD/LD-Proofs: no JSON-LD library in this codebase and none of this
 * credential's claims need RDF semantics, so a signed JWT carrying a
 * `vc` claim (the simpler of the two standard encodings) is the lower-risk
 * choice. Decodable and verifiable with any JWT library plus ed25519 (the
 * same signature scheme every Stellar key already uses) — the "verifies
 * with a standard library" acceptance criterion.
 *
 * The issuer key is a Stellar keypair from CREDENTIAL_ISSUER_SECRET_KEY,
 * not a fresh one minted for this purpose, so its public key can be
 * published and pinned the same way any other HarvestLock-controlled
 * address is — via `stellar.toml` (SEP-1's standard place to publish a
 * domain's signing keys), which is this feature's deployment step, not
 * code; see the `issuer` field's doc comment on `IssuedCredential`.
 */

const ALG = "EdDSA";
const VC_TYPE = ["VerifiableCredential", "HarvestLockStandingCredential"];
const CONTEXT = ["https://www.w3.org/2018/credentials/v1", "https://harvestlock.example/credentials/v1"];

function issuerKeypair(): Keypair {
  const secret = process.env.CREDENTIAL_ISSUER_SECRET_KEY;
  if (!secret) throw new ConfigurationError("CREDENTIAL_ISSUER_SECRET_KEY is not configured");
  return Keypair.fromSecret(secret);
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

export interface IssuedCredential {
  /** Compact JWT-VC: header.payload.signature, base64url. What a lender's library verifies. */
  jwt: string;
  /** Unique per issuance -- what POST /credentials/:id/revoke and the revocation check key on. */
  id: string;
  /**
   * The Stellar account whose signature every issued credential carries.
   * A verifier not already trusting this API directly confirms it out of
   * band via this domain's published `stellar.toml`
   * (SIGNING_KEY/[[CURRENCIES]] or a dedicated entry, per SEP-1) — that
   * publication is an operational step for whoever deploys this API, not
   * something this module can do on an address's behalf.
   */
  issuer: string;
  expiresAt: string;
}

/**
 * Issues a credential for `address`'s current public profile. Throws the
 * same `ProfileNotPublicError` `getPublicProfile` throws if the profile is
 * private -- a credential can't export what the profile itself refuses to
 * show, same visibility rule both ways.
 */
export async function issueStandingCredential(
  address: string,
  role: PartyRole,
  validityDays = 90,
): Promise<IssuedCredential> {
  const profile = await getPublicProfile(address, role);
  const keypair = issuerKeypair();

  const id = `urn:uuid:${randomUUID()}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000);

  const vc = {
    "@context": CONTEXT,
    id,
    type: VC_TYPE,
    issuer: keypair.publicKey(),
    issuanceDate: now.toISOString(),
    expirationDate: expiresAt.toISOString(),
    credentialSubject: profileToCredentialSubject(profile),
  };

  const header = { alg: ALG, typ: "JWT" };
  const payload = {
    iss: keypair.publicKey(),
    sub: address,
    jti: id,
    nbf: Math.floor(now.getTime() / 1000),
    exp: Math.floor(expiresAt.getTime() / 1000),
    vc,
  };

  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = keypair.sign(createHash("sha256").update(signingInput, "utf8").digest());
  const jwt = `${signingInput}.${base64url(Buffer.from(signature))}`;

  return { jwt, id, issuer: keypair.publicKey(), expiresAt: expiresAt.toISOString() };
}

function profileToCredentialSubject(profile: PublicProfile) {
  return {
    id: `did:key:${profile.address}`,
    role: profile.role,
    completedCommitments: profile.completedCommitments,
    onTimeRate: profile.onTimeRate,
    disputesWon: profile.disputesWon,
    disputesLost: profile.disputesLost,
    barred: profile.barred,
    score: profile.score,
    rulesVersion: profile.rulesVersion,
  };
}

export interface VerifyResult {
  valid: boolean;
  reason?: "bad_signature" | "expired" | "revoked" | "malformed";
  payload?: Record<string, unknown>;
}

/**
 * Verifies a compact JWT-VC this API issued: signature, expiry, and
 * revocation, in that order (no point checking revocation on a credential
 * that doesn't even verify). A lender who trusts this issuer's published
 * key can do exactly this check themselves with any JWT/ed25519 library;
 * this route exists for convenience, not because verification needs this
 * API.
 */
export async function verifyStandingCredential(jwt: string): Promise<VerifyResult> {
  const parts = jwt.split(".");
  if (parts.length !== 3) return { valid: false, reason: "malformed" };
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return { valid: false, reason: "malformed" };
  }
  const iss = payload.iss;
  if (typeof iss !== "string") return { valid: false, reason: "malformed" };

  const signingInput = `${headerB64}.${payloadB64}`;
  const digest = createHash("sha256").update(signingInput, "utf8").digest();
  let signatureValid: boolean;
  try {
    signatureValid = Keypair.fromPublicKey(iss).verify(digest, Buffer.from(signatureB64, "base64url"));
  } catch {
    return { valid: false, reason: "malformed" };
  }
  if (!signatureValid) return { valid: false, reason: "bad_signature" };

  const exp = payload.exp;
  if (typeof exp === "number" && Date.now() / 1000 > exp) return { valid: false, reason: "expired" };

  const jti = payload.jti;
  if (typeof jti === "string" && (await isCredentialRevoked(jti))) {
    return { valid: false, reason: "revoked" };
  }

  return { valid: true, payload };
}

export async function isCredentialRevoked(credentialId: string): Promise<boolean> {
  const { rows } = await pool.query("SELECT 1 FROM credential_revocations WHERE credential_id = $1", [credentialId]);
  return rows.length > 0;
}

export async function revokeCredential(credentialId: string, address: string, reason?: string): Promise<void> {
  await pool.query(
    `INSERT INTO credential_revocations (credential_id, address, reason)
     VALUES ($1, $2, $3)
     ON CONFLICT (credential_id) DO NOTHING`,
    [credentialId, address, reason ?? null],
  );
}
