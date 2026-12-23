import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { pool } from "./pool.js";
import { normalizeNigerianPhone, type SmsProvider, type SimSwapSignal } from "../sms/provider.js";
import { HttpError } from "../errors.js";

/**
 * Issue #507: phone + OTP login for cooperative members, with SIM-swap
 * safeguards.
 *
 * Design notes:
 * - No raw phone number is ever stored in these auth tables. Phones are
 *   keyed by HMAC-SHA256(MEMBER_AUTH_PEPPER, normalized digits), so a
 *   leaked database cannot be brute-forced against the small Nigerian
 *   number keyspace. Allocation rows are matched once at OTP request time
 *   and their ids carried on the challenge/session instead.
 * - OTP codes are stored as HMAC-SHA256(fresh salt, code), only in the one
 *   outgoing SMS is the code ever plaintext.
 * - A verified member session is read-only (`member_read`). It never
 *   authorises money movement; payout-affecting routes additionally check
 *   the SIM-swap / phone-change cool-down before acting.
 */

export interface MemberAuthConfig {
  otpTtlSecs: number;
  otpMaxAttempts: number;
  otpResendCooldownSecs: number;
  otpWindowSecs: number;
  otpMaxPerWindow: number;
  sessionTtlSecs: number;
  simSwapCooldownDays: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function memberAuthConfig(env: NodeJS.ProcessEnv = process.env): MemberAuthConfig {
  return {
    otpTtlSecs: positiveInt(env.MEMBER_OTP_TTL_SECS, 300),
    otpMaxAttempts: positiveInt(env.MEMBER_OTP_MAX_ATTEMPTS, 5),
    otpResendCooldownSecs: positiveInt(env.MEMBER_OTP_RESEND_COOLDOWN_SECS, 60),
    otpWindowSecs: positiveInt(env.MEMBER_OTP_WINDOW_SECS, 15 * 60),
    otpMaxPerWindow: positiveInt(env.MEMBER_OTP_MAX_PER_WINDOW, 5),
    sessionTtlSecs: positiveInt(env.MEMBER_SESSION_TTL_SECS, 15 * 60),
    simSwapCooldownDays: positiveInt(env.MEMBER_SIM_SWAP_COOLDOWN_DAYS, 7),
  };
}

/** Server-side pepper for deterministic phone lookup. Override in deployment. */
function memberPepper(env: NodeJS.ProcessEnv = process.env): string {
  return env.MEMBER_AUTH_PEPPER?.trim() || "harvestlock-dev-member-auth-pepper";
}

export function normalizeMemberPhone(raw: string): string | null {
  return normalizeNigerianPhone(raw);
}

export function memberPhoneHash(rawPhone: string, env: NodeJS.ProcessEnv = process.env): string {
  const normalized = normalizeMemberPhone(rawPhone);
  if (!normalized) throw new HttpError(400, "phoneNumber is not a valid Nigerian number");
  return createHmac("sha256", memberPepper(env)).update(normalized).digest("hex");
}

function hashOtp(saltHex: string, code: string): string {
  return createHmac("sha256", Buffer.from(saltHex, "hex")).update(code).digest("hex");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function phoneVariants(normalized: string): string[] {
  const local = normalized.startsWith("234") ? `0${normalized.slice(3)}` : normalized;
  return [...new Set([normalized, `+${normalized}`, local, `+${local}`])];
}

async function lookupMemberIds(phone: string): Promise<string[]> {
  const normalized = normalizeMemberPhone(phone);
  if (!normalized) return [];
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM allocation_members
     WHERE phone_number = ANY($1::text[]) AND erased_at IS NULL
     ORDER BY created_at`,
    [phoneVariants(normalized)],
  );
  return rows.map((r) => r.id);
}

export interface PayoutBlock {
  blocked: boolean;
  reason?: "sim_swap_signal" | "phone_change_cool_down";
  blockedUntil?: string;
}

/**
 * Decides whether a member session may perform a payout-affecting action.
 * True when either (a) the SMS provider reported a recent SIM swap at OTP
 * time, or (b) a phone change was recorded inside the cool-down window.
 */
export async function getPayoutBlock(
  phoneHash: string,
  opts: { simSwapFlag?: boolean; now?: Date; env?: NodeJS.ProcessEnv } = {},
): Promise<PayoutBlock> {
  const now = opts.now ?? new Date();
  const cfg = memberAuthConfig(opts.env);
  const windowMs = cfg.simSwapCooldownDays * 24 * 60 * 60 * 1000;
  if (opts.simSwapFlag) {
    return {
      blocked: true,
      reason: "sim_swap_signal",
      blockedUntil: new Date(now.getTime() + windowMs).toISOString(),
    };
  }
  const { rows } = await pool.query<{ changed_at: Date; recent_swap: boolean }>(
    `SELECT changed_at, recent_swap FROM member_phone_changes
     WHERE phone_hash = $1 ORDER BY changed_at DESC LIMIT 1`,
    [phoneHash],
  );
  const latest = rows[0];
  if (!latest) return { blocked: false };
  const changedAt = new Date(latest.changed_at);
  const until = new Date(changedAt.getTime() + windowMs);
  if (until.getTime() > now.getTime()) {
    return {
      blocked: true,
      reason: latest.recent_swap ? "sim_swap_signal" : "phone_change_cool_down",
      blockedUntil: until.toISOString(),
    };
  }
  return { blocked: false };
}

/** Records a phone-number change (or provider SIM-swap signal) for the cool-down. */
export async function recordMemberPhoneChange(
  rawPhone: string,
  opts: { changedAt?: Date; recentSwap?: boolean; source?: "user" | "provider" | "ussd"; env?: NodeJS.ProcessEnv } = {},
): Promise<{ phoneHash: string; changedAt: string; recentSwap: boolean; source: string }> {
  const phoneHash = memberPhoneHash(rawPhone, opts.env);
  const changedAt = opts.changedAt ?? new Date();
  const source = opts.source ?? "user";
  const recentSwap = opts.recentSwap ?? false;
  await pool.query(
    `INSERT INTO member_phone_changes (phone_hash, changed_at, recent_swap, source)
     VALUES ($1, $2, $3, $4)`,
    [phoneHash, changedAt, recentSwap, source],
  );
  return { phoneHash, changedAt: changedAt.toISOString(), recentSwap, source };
}

export interface RequestOtpResult {
  challengeId: string;
  expiresAt: string;
  phoneLast4: string;
  resendAfterSecs: number;
}

export async function requestMemberOtp(opts: {
  phoneNumber: string;
  provider: SmsProvider;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<RequestOtpResult> {
  const cfg = memberAuthConfig(opts.env);
  const now = opts.now ?? new Date();
  const normalized = normalizeMemberPhone(opts.phoneNumber);
  if (!normalized) throw new HttpError(400, "phoneNumber is not a valid Nigerian number");
  const phoneHash = memberPhoneHash(normalized, opts.env);

  const windowStart = new Date(now.getTime() - cfg.otpWindowSecs * 1000);
  const { rows: throttle } = await pool.query<{ count: number; latest: Date | null }>(
    `SELECT count(*)::int AS count, max(created_at) AS latest
     FROM member_otp_challenges WHERE phone_hash = $1 AND created_at > $2`,
    [phoneHash, windowStart],
  );
  const stats = throttle[0];
  if ((stats?.count ?? 0) >= cfg.otpMaxPerWindow) {
    throw new HttpError(429, "too many OTP requests for this number; try again later");
  }
  if (stats?.latest) {
    const elapsedMs = now.getTime() - new Date(stats.latest).getTime();
    if (elapsedMs < cfg.otpResendCooldownSecs * 1000) {
      throw new HttpError(429, "please wait before requesting another code");
    }
  }

  let signal: SimSwapSignal | null = null;
  if (opts.provider.simSwapSignal) {
    try {
      signal = await opts.provider.simSwapSignal(normalized);
    } catch {
      // A provider-side signal failure must not block a legitimate member
      // from logging in; the missing signal is treated as "not screened".
      signal = null;
    }
  }

  const memberIds = await lookupMemberIds(normalized);
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const salt = randomBytes(32).toString("hex");
  const codeHash = hashOtp(salt, code);
  const expiresAt = new Date(now.getTime() + cfg.otpTtlSecs * 1000);
  const changedAt = signal?.changedAt ? new Date(signal.changedAt) : null;
  const simSwapFlag = signal?.swappedRecently === true;

  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO member_otp_challenges
       (phone_hash, code_hash, code_salt, member_ids, sim_swap_flag, sim_swap_changed_at,
        max_attempts, expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [phoneHash, codeHash, salt, memberIds, simSwapFlag, changedAt, cfg.otpMaxAttempts, expiresAt, now],
  );
  const challengeId = rows[0]!.id;

  try {
    await opts.provider.send(
      normalized,
      `HarvestLock: Your login code is ${code}. It expires in ${Math.ceil(cfg.otpTtlSecs / 60)} minutes. Never share it.`,
    );
  } catch {
    // Do not leave a live hashed code behind if the SMS never left.
    await pool.query("DELETE FROM member_otp_challenges WHERE id = $1", [challengeId]);
    throw new HttpError(503, "could not send the login code; try again shortly");
  }

  return {
    challengeId,
    expiresAt: expiresAt.toISOString(),
    phoneLast4: normalized.slice(-4),
    resendAfterSecs: cfg.otpResendCooldownSecs,
  };
}

export interface IssuedMemberSession {
  token: string;
  expiresAt: string;
  sessionId: string;
  scope: "member_read";
  memberIds: string[];
  payoutBlocked: boolean;
  payoutBlockedReason?: PayoutBlock["reason"];
  payoutBlockedUntil?: string;
}

export async function verifyMemberOtp(opts: {
  challengeId: string;
  code: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): Promise<IssuedMemberSession> {
  const cfg = memberAuthConfig(opts.env);
  const now = opts.now ?? new Date();
  const client = await pool.connect();
  let failure: { status: number; message: string } | null = null;
  let issued: Omit<IssuedMemberSession, "payoutBlocked" | "payoutBlockedReason" | "payoutBlockedUntil"> | null = null;
  let phoneHash = "";
  let simSwapFlag = false;
  let committed = false;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{
      id: string;
      phone_hash: string;
      code_hash: string;
      code_salt: string;
      member_ids: string[];
      sim_swap_flag: boolean;
      sim_swap_changed_at: Date | null;
      attempts: number;
      max_attempts: number;
      expires_at: Date;
      consumed_at: Date | null;
    }>("SELECT * FROM member_otp_challenges WHERE id = $1 FOR UPDATE", [opts.challengeId]);
    const row = rows[0];
    if (!row) {
      failure = { status: 401, message: "invalid or expired code" };
      await client.query("ROLLBACK");
    } else if (row.consumed_at) {
      failure = { status: 401, message: "code has already been used" };
      await client.query("ROLLBACK");
    } else if (new Date(row.expires_at).getTime() <= now.getTime()) {
      failure = { status: 401, message: "code has expired" };
      await client.query("ROLLBACK");
    } else if (row.attempts >= row.max_attempts) {
      failure = { status: 429, message: "too many incorrect attempts; request a new code" };
      await client.query("ROLLBACK");
    } else {
      const expected = Buffer.from(hashOtp(row.code_salt, opts.code), "hex");
      const given = Buffer.from(row.code_hash, "hex");
      const matches = expected.length === given.length && timingSafeEqual(expected, given);
      if (!matches) {
        const attempts = row.attempts + 1;
        await client.query("UPDATE member_otp_challenges SET attempts = $2 WHERE id = $1", [row.id, attempts]);
        await client.query("COMMIT");
        committed = true;
        failure =
          attempts >= row.max_attempts
            ? { status: 429, message: "too many incorrect attempts; request a new code" }
            : { status: 401, message: "incorrect code" };
      } else {
        await client.query("UPDATE member_otp_challenges SET consumed_at = now() WHERE id = $1", [row.id]);
        if (row.sim_swap_flag || row.sim_swap_changed_at) {
          await client.query(
            `INSERT INTO member_phone_changes (phone_hash, changed_at, recent_swap, source)
             VALUES ($1, COALESCE($2::timestamptz, $3::timestamptz), $4, 'provider')`,
            [row.phone_hash, row.sim_swap_changed_at, now, row.sim_swap_flag],
          );
        }
        const token = randomBytes(32).toString("base64url");
        const expiresAt = new Date(now.getTime() + cfg.sessionTtlSecs * 1000);
        const { rows: inserted } = await client.query<{ id: string }>(
          `INSERT INTO member_auth_sessions
             (token_hash, phone_hash, member_ids, scope, sim_swap_flag, expires_at)
           VALUES ($1, $2, $3, 'member_read', $4, $5)
           RETURNING id`,
          [hashToken(token), row.phone_hash, row.member_ids, row.sim_swap_flag, expiresAt],
        );
        await client.query("COMMIT");
        committed = true;
        phoneHash = row.phone_hash;
        simSwapFlag = row.sim_swap_flag;
        issued = {
          token,
          expiresAt: expiresAt.toISOString(),
          sessionId: inserted[0]!.id,
          scope: "member_read",
          memberIds: row.member_ids,
        };
      }
    }
  } catch (err) {
    if (!committed) await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  if (failure) throw new HttpError(failure.status, failure.message);
  if (!issued) throw new HttpError(500, "member session could not be issued");
  const block = await getPayoutBlock(phoneHash, { simSwapFlag, now, env: opts.env });
  return {
    ...issued,
    payoutBlocked: block.blocked,
    payoutBlockedReason: block.reason,
    payoutBlockedUntil: block.blockedUntil,
  };
}

export interface VerifiedMemberSession {
  id: string;
  phoneHash: string;
  memberIds: string[];
  scope: "member_read";
  simSwapFlag: boolean;
  expiresAt: Date;
}

export async function authenticateMemberSession(token: string): Promise<VerifiedMemberSession | null> {
  if (typeof token !== "string" || token.length < 16) return null;
  const { rows } = await pool.query<{
    id: string;
    phone_hash: string;
    member_ids: string[];
    scope: "member_read";
    sim_swap_flag: boolean;
    expires_at: Date;
  }>(
    `SELECT id, phone_hash, member_ids, scope, sim_swap_flag, expires_at
     FROM member_auth_sessions
     WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [hashToken(token)],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    phoneHash: row.phone_hash,
    memberIds: row.member_ids,
    scope: row.scope,
    simSwapFlag: row.sim_swap_flag,
    expiresAt: new Date(row.expires_at),
  };
}

export async function revokeMemberSession(token: string): Promise<boolean> {
  if (typeof token !== "string" || token.length < 16) return false;
  const { rowCount } = await pool.query(
    "UPDATE member_auth_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL",
    [hashToken(token)],
  );
  return (rowCount ?? 0) > 0;
}

export interface MemberAllocationView {
  id: string;
  contractId: string;
  shareBps: number;
  memberHash: string;
  payoutAddress: string | null;
  createdAt: string;
}

/** Read-only view of the allocations attached to a verified member session. */
export async function getMemberAllocations(session: VerifiedMemberSession): Promise<MemberAllocationView[]> {
  if (session.memberIds.length === 0) return [];
  const { rows } = await pool.query<{
    id: string;
    contract_id: string;
    share_bps: number;
    member_hash: string;
    payout_address: string | null;
    created_at: Date;
  }>(
    `SELECT id, contract_id, share_bps, member_hash, payout_address, created_at
     FROM allocation_members
     WHERE id = ANY($1::uuid[]) AND erased_at IS NULL
     ORDER BY created_at`,
    [session.memberIds],
  );
  return rows.map((r) => ({
    id: r.id,
    contractId: r.contract_id,
    shareBps: r.share_bps,
    memberHash: r.member_hash,
    payoutAddress: r.payout_address,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}
