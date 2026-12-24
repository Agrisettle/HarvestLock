import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { StrKey } from "@stellar/stellar-sdk";
import { pool } from "./db/pool.js";
import { HttpError } from "./errors.js";
import { verifySignedMessage } from "./mediation.js";
import { bearerToken } from "./memberAuthRoutes.js";

/**
 * Issue #508 backend: wallet challenge -> short-lived access token + refresh
 * token session for the three frontends.
 *
 * Tokens are opaque random values stored as SHA-256 hashes in auth_sessions
 * (never raw), with a short access TTL and rotating single-use refresh
 * tokens. The challenge is SEP-53 signed by the connected wallet, so the API
 * never receives or holds a private key.
 */

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function config() {
  return {
    challengeTtlSecs: positiveInt(process.env.AUTH_CHALLENGE_TTL_SECS, 300),
    accessTtlSecs: positiveInt(process.env.AUTH_ACCESS_TTL_SECS, 300),
    refreshTtlSecs: positiveInt(process.env.AUTH_REFRESH_TTL_SECS, 12 * 60 * 60),
  };
}

const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

interface IssuedSession {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  refreshExpiresAt: string;
}

async function issueSession(publicKey: string, now = new Date()): Promise<IssuedSession> {
  const cfg = config();
  const accessToken = randomBytes(32).toString("base64url");
  const refreshToken = randomBytes(32).toString("base64url");
  const accessExpiresAt = new Date(now.getTime() + cfg.accessTtlSecs * 1000);
  const refreshExpiresAt = new Date(now.getTime() + cfg.refreshTtlSecs * 1000);
  await pool.query(
    `INSERT INTO auth_sessions
       (public_key, access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [publicKey, sha256Hex(accessToken), sha256Hex(refreshToken), accessExpiresAt, refreshExpiresAt, now],
  );
  return {
    accessToken,
    refreshToken,
    expiresAt: accessExpiresAt.toISOString(),
    refreshExpiresAt: refreshExpiresAt.toISOString(),
  };
}

export async function walletSessionFromRequest(req: FastifyRequest): Promise<{ publicKey: string; expiresAt: Date }> {
  const token = bearerToken(req);
  if (!token) throw new HttpError(401, "session token required");
  const { rows } = await pool.query<{ public_key: string; access_expires_at: Date }>(
    `SELECT public_key, access_expires_at FROM auth_sessions
     WHERE access_token_hash = $1 AND revoked_at IS NULL AND access_expires_at > now()`,
    [sha256Hex(token)],
  );
  const row = rows[0];
  if (!row) throw new HttpError(401, "session expired or invalid");
  return { publicKey: row.public_key, expiresAt: new Date(row.access_expires_at) };
}

export function registerSessionAuthRoutes(app: FastifyInstance) {
  app.post<{ Body: { publicKey?: unknown } }>("/auth/challenge", async (req) => {
    const publicKey = req.body.publicKey;
    if (typeof publicKey !== "string" || !StrKey.isValidEd25519PublicKey(publicKey)) {
      throw new HttpError(400, "publicKey must be a valid Stellar public key");
    }
    const cfg = config();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + cfg.challengeTtlSecs * 1000);
    const nonce = randomBytes(16).toString("hex");
    const issued = Math.floor(now.getTime() / 1000);
    const challenge = [
      "HarvestLock session auth v1",
      `address: ${publicKey}`,
      `nonce: ${nonce}`,
      `issued: ${issued}`,
      `expires: ${Math.floor(expiresAt.getTime() / 1000)}`,
    ].join("\n");
    await pool.query(
      `INSERT INTO auth_challenges (public_key, nonce, challenge, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [publicKey, nonce, challenge, expiresAt, now],
    );
    return { nonce, challenge, expiresAt: expiresAt.toISOString() };
  });

  app.post<{ Body: { publicKey?: unknown; signature?: unknown; nonce?: unknown } }>("/auth/verify", async (req) => {
    const { publicKey, signature, nonce } = req.body;
    if (typeof publicKey !== "string" || !StrKey.isValidEd25519PublicKey(publicKey)) {
      throw new HttpError(400, "publicKey must be a valid Stellar public key");
    }
    if (typeof signature !== "string" || signature.trim().length === 0) {
      throw new HttpError(400, "signature is required");
    }
    if (nonce !== undefined && typeof nonce !== "string") {
      throw new HttpError(400, "nonce must be a string");
    }

    const params: unknown[] = [publicKey];
    let where = "public_key = $1 AND consumed_at IS NULL AND expires_at > now()";
    if (typeof nonce === "string") {
      params.push(nonce);
      where += " AND nonce = $2";
    }
    const { rows } = await pool.query<{ id: string; challenge: string }>(
      `SELECT id, challenge FROM auth_challenges
       WHERE ${where} ORDER BY created_at DESC LIMIT 1`,
      params,
    );
    const row = rows[0];
    if (!row) throw new HttpError(401, "challenge expired or already used");
    if (!verifySignedMessage(publicKey, row.challenge, signature)) {
      throw new HttpError(401, "signature does not match the challenge");
    }
    const consumed = await pool.query(
      `UPDATE auth_challenges SET consumed_at = now()
       WHERE id = $1 AND consumed_at IS NULL AND expires_at > now() RETURNING id`,
      [row.id],
    );
    if ((consumed.rowCount ?? 0) === 0) {
      throw new HttpError(401, "challenge expired or already used");
    }
    return issueSession(publicKey);
  });

  app.post<{ Body: { refreshToken?: unknown } }>("/auth/refresh", async (req) => {
    const refreshToken = req.body.refreshToken;
    if (typeof refreshToken !== "string" || refreshToken.trim().length === 0) {
      throw new HttpError(400, "refreshToken is required");
    }
    const client = await pool.connect();
    let publicKey: string | null = null;
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<{ id: string; public_key: string }>(
        `SELECT id, public_key FROM auth_sessions
         WHERE refresh_token_hash = $1 AND revoked_at IS NULL AND refresh_expires_at > now()
         FOR UPDATE`,
        [sha256Hex(refreshToken)],
      );
      const row = rows[0];
      if (!row) {
        await client.query("ROLLBACK");
      } else {
        // Rotate: the old refresh token is single-use. A replay of it will
        // find revoked_at set and be refused.
        await client.query("UPDATE auth_sessions SET revoked_at = now() WHERE id = $1", [row.id]);
        const cfg = config();
        const now = new Date();
        const accessToken = randomBytes(32).toString("base64url");
        const nextRefreshToken = randomBytes(32).toString("base64url");
        const accessExpiresAt = new Date(now.getTime() + cfg.accessTtlSecs * 1000);
        const refreshExpiresAt = new Date(now.getTime() + cfg.refreshTtlSecs * 1000);
        await client.query(
          `INSERT INTO auth_sessions
             (public_key, access_token_hash, refresh_token_hash, access_expires_at, refresh_expires_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [row.public_key, sha256Hex(accessToken), sha256Hex(nextRefreshToken), accessExpiresAt, refreshExpiresAt, now],
        );
        await client.query("COMMIT");
        publicKey = row.public_key;
        return {
          accessToken,
          refreshToken: nextRefreshToken,
          expiresAt: accessExpiresAt.toISOString(),
          refreshExpiresAt: refreshExpiresAt.toISOString(),
        };
      }
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    if (!publicKey) throw new HttpError(401, "refresh token expired or revoked");
    throw new HttpError(401, "refresh token expired or revoked");
  });

  app.post<{ Body: { refreshToken?: unknown } }>("/auth/logout", async (req) => {
    const token = bearerToken(req);
    const refreshToken = typeof req.body.refreshToken === "string" ? req.body.refreshToken : null;
    const hashes: string[] = [];
    if (token) hashes.push(sha256Hex(token));
    if (refreshToken) hashes.push(sha256Hex(refreshToken));
    if (hashes.length > 0) {
      await pool.query(
        `UPDATE auth_sessions SET revoked_at = now()
         WHERE revoked_at IS NULL AND (access_token_hash = ANY($1::text[]) OR refresh_token_hash = ANY($1::text[]))`,
        [hashes],
      );
    }
    return { ok: true };
  });

  app.get("/auth/me", async (req) => {
    const session = await walletSessionFromRequest(req);
    return { publicKey: session.publicKey, expiresAt: session.expiresAt.toISOString() };
  });
}
