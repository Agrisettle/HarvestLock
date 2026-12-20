import "dotenv/config";
import { describe, it, expect, beforeAll } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { setProfileVisibility } from "../src/db/profileVisibility.js";
import { issueStandingCredential, revokeCredential, verifyStandingCredential } from "../src/credentials.js";
import { ProfileNotPublicError } from "../src/profile.js";
import { ConfigurationError } from "../src/errors.js";

function randomAddress(): string {
  return Keypair.random().publicKey();
}

/**
 * Exercises the issuer key end to end against a throwaway Stellar keypair
 * -- never a funded/real account, same "no testnet call needed" discipline
 * test/reputation.test.ts documents for its own random addresses. Signing
 * and verifying an ed25519 signature are both local, so this needs no
 * network access either.
 */
beforeAll(() => {
  process.env.CREDENTIAL_ISSUER_SECRET_KEY = Keypair.random().secret();
});

describe("export standing as a verifiable credential (#571)", () => {
  it("issues a JWT-VC that verifies against the issuer's own key", async () => {
    const buyer = randomAddress();
    const credential = await issueStandingCredential(buyer, "buyer");
    expect(credential.jwt.split(".")).toHaveLength(3);

    const result = await verifyStandingCredential(credential.jwt);
    expect(result.valid).toBe(true);
    expect((result.payload?.vc as { credentialSubject: { role: string } } | undefined)?.credentialSubject.role).toBe(
      "buyer",
    );
  });

  it("refuses to issue for a cooperative that hasn't opted into a public profile", async () => {
    const cooperative = randomAddress();
    await expect(issueStandingCredential(cooperative, "cooperative")).rejects.toBeInstanceOf(ProfileNotPublicError);
  });

  it("issues for a cooperative once it opts in", async () => {
    const cooperative = randomAddress();
    await setProfileVisibility(cooperative, "cooperative", true);
    const credential = await issueStandingCredential(cooperative, "cooperative");
    const result = await verifyStandingCredential(credential.jwt);
    expect(result.valid).toBe(true);
  });

  it("a tampered payload fails signature verification", async () => {
    const buyer = randomAddress();
    const credential = await issueStandingCredential(buyer, "buyer");
    const [header, , signature] = credential.jwt.split(".");
    const tamperedPayload = Buffer.from(JSON.stringify({ iss: "GTAMPERED", sub: buyer })).toString("base64url");
    const tampered = `${header}.${tamperedPayload}.${signature}`;

    const result = await verifyStandingCredential(tampered);
    expect(result.valid).toBe(false);
  });

  it("a malformed credential is rejected, not thrown", async () => {
    const result = await verifyStandingCredential("not-a-jwt");
    expect(result).toEqual({ valid: false, reason: "malformed" });
  });

  it("revoking a credential makes it fail verification afterward, not retroactively true before", async () => {
    const buyer = randomAddress();
    const credential = await issueStandingCredential(buyer, "buyer");
    expect((await verifyStandingCredential(credential.jwt)).valid).toBe(true);

    await revokeCredential(credential.id, buyer, "superseded");

    const result = await verifyStandingCredential(credential.jwt);
    expect(result).toMatchObject({ valid: false, reason: "revoked" });
  });

  it("refuses to issue with no issuer key configured", async () => {
    const saved = process.env.CREDENTIAL_ISSUER_SECRET_KEY;
    delete process.env.CREDENTIAL_ISSUER_SECRET_KEY;
    try {
      await expect(issueStandingCredential(randomAddress(), "buyer")).rejects.toBeInstanceOf(ConfigurationError);
    } finally {
      process.env.CREDENTIAL_ISSUER_SECRET_KEY = saved;
    }
  });
});
