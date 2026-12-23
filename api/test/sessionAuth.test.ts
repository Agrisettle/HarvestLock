import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { signMessageForTest } from "../src/mediation.js";

/** Issue #508 backend: wallet challenge -> access/refresh token sessions. */

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildServer();
});

afterAll(async () => {
  await app.close();
});

async function signIn(keypair = Keypair.random()) {
  const publicKey = keypair.publicKey();
  const challengeRes = await app.inject({
    method: "POST",
    url: "/v1/auth/challenge",
    payload: { publicKey },
  });
  expect(challengeRes.statusCode).toBe(200);
  const { challenge, nonce } = challengeRes.json() as { challenge: string; nonce: string };
  const signature = signMessageForTest(keypair, challenge);
  const verifyRes = await app.inject({
    method: "POST",
    url: "/v1/auth/verify",
    payload: { publicKey, nonce, signature },
  });
  return { publicKey, nonce, signature, verifyRes };
}

describe("wallet session auth (#508)", () => {
  it("issues an access + refresh session from a signed challenge", async () => {
    const keypair = Keypair.random();
    const { verifyRes } = await signIn(keypair);
    expect(verifyRes.statusCode).toBe(200);
    const body = verifyRes.json() as { accessToken: string; refreshToken: string; expiresAt: string };
    expect(body.accessToken.length).toBeGreaterThan(20);
    expect(body.refreshToken.length).toBeGreaterThan(20);

    const me = await app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: `Bearer ${body.accessToken}` },
    });
    expect(me.statusCode).toBe(200);
    expect((me.json() as { publicKey: string }).publicKey).toBe(keypair.publicKey());
  });

  it("rejects a challenge replay", async () => {
    const keypair = Keypair.random();
    const { publicKey, nonce, signature, verifyRes } = await signIn(keypair);
    expect(verifyRes.statusCode).toBe(200);
    const replay = await app.inject({
      method: "POST",
      url: "/v1/auth/verify",
      payload: { publicKey, nonce, signature },
    });
    expect(replay.statusCode).toBe(401);
  });

  it("rejects a bad signature", async () => {
    const keypair = Keypair.random();
    const publicKey = keypair.publicKey();
    const challengeRes = await app.inject({
      method: "POST",
      url: "/v1/auth/challenge",
      payload: { publicKey },
    });
    const { nonce } = challengeRes.json() as { nonce: string };
    const other = signMessageForTest(Keypair.random(), "wrong message");
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/verify",
      payload: { publicKey, nonce, signature: other },
    });
    expect(res.statusCode).toBe(401);
  });

  it("rotates refresh tokens and refuses reuse of the old one", async () => {
    const { verifyRes } = await signIn();
    const original = verifyRes.json() as { accessToken: string; refreshToken: string };

    const refreshed = await app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      payload: { refreshToken: original.refreshToken },
    });
    expect(refreshed.statusCode).toBe(200);
    const next = refreshed.json() as { accessToken: string; refreshToken: string };
    expect(next.refreshToken).not.toBe(original.refreshToken);

    const replay = await app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      payload: { refreshToken: original.refreshToken },
    });
    expect(replay.statusCode).toBe(401);

    // The old access token is tied to the revoked session too.
    const oldMe = await app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: `Bearer ${original.accessToken}` },
    });
    expect(oldMe.statusCode).toBe(401);
    const newMe = await app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: `Bearer ${next.accessToken}` },
    });
    expect(newMe.statusCode).toBe(200);
  });

  it("revokes the session on logout", async () => {
    const { verifyRes } = await signIn();
    const session = verifyRes.json() as { accessToken: string; refreshToken: string };
    const logout = await app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { authorization: `Bearer ${session.accessToken}` },
      payload: { refreshToken: session.refreshToken },
    });
    expect(logout.statusCode).toBe(200);
    const me = await app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: `Bearer ${session.accessToken}` },
    });
    expect(me.statusCode).toBe(401);
    const refreshed = await app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      payload: { refreshToken: session.refreshToken },
    });
    expect(refreshed.statusCode).toBe(401);
  });
});
