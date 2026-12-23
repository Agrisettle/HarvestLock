import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomInt, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { pool } from "../src/db/pool.js";
import { stageAllocationMembers, recordAllocationMembers } from "../src/db/allocationMembers.js";
import type { SmsProvider, SimSwapSignal } from "../src/sms/provider.js";
import { memberPhoneHash, recordMemberPhoneChange } from "../src/db/memberAuth.js";

/**
 * Issue #507: phone + OTP login for cooperative members with SIM-swap
 * safeguards. Postgres and the Fastify routes are real; the SMS gateway is
 * replaced with a capturing provider (same pattern as notifications.test.ts).
 */

class CapturingProvider implements SmsProvider {
  readonly name = "capturing";
  sent: { to: string; text: string }[] = [];
  nextSignal: SimSwapSignal | null = null;

  async send(to: string, text: string): Promise<{ messageId: string | null }> {
    this.sent.push({ to, text });
    return { messageId: `otp-${this.sent.length}` };
  }

  async simSwapSignal(): Promise<SimSwapSignal | null> {
    return this.nextSignal;
  }

  lastCode(): string {
    const last = this.sent[this.sent.length - 1];
    const match = last?.text.match(/code is (\d{6})/);
    if (!match) throw new Error(`no OTP code in captured SMS: ${last?.text ?? "<none>"}`);
    return match[1]!;
  }
}

function uniquePhone(): string {
  // 234 + 80/81/90/91 + 8 random digits -> valid Nigerian mobile shape.
  const prefix = ["80", "81", "90", "91"][randomInt(0, 4)]!;
  let rest = "";
  for (let i = 0; i < 8; i++) rest += String(randomInt(0, 10));
  return `234${prefix}${rest}`;
}

const provider = new CapturingProvider();
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildServer({ smsProvider: provider });
});

afterAll(async () => {
  await app.close();
});

async function requestOtp(phone: string): Promise<{ status: number; body: Record<string, unknown>; code: string }> {
  const res = await app.inject({
    method: "POST",
    url: "/v1/member-auth/otp",
    payload: { phoneNumber: `+${phone}` },
  });
  const body = res.json() as Record<string, unknown>;
  return { status: res.statusCode, body, code: res.statusCode === 200 ? provider.lastCode() : "" };
}

async function verifyOtp(challengeId: unknown, code: string) {
  return app.inject({
    method: "POST",
    url: "/v1/member-auth/verify",
    payload: { challengeId, code },
  });
}

describe("member OTP auth (#507)", () => {
  it("logs a member in with a hashed OTP and exposes only their own read-only allocations", async () => {
    const phone = uniquePhone();
    const contractId = `CTEST${randomUUID().replace(/-/g, "").slice(0, 40).toUpperCase()}`;
    const [staged] = stageAllocationMembers([{ phoneNumber: `+${phone}`, shareBps: 2_500 }]);
    await recordAllocationMembers(contractId, [staged!]);

    const otp = await requestOtp(phone);
    expect(otp.status).toBe(200);
    expect(otp.body.phoneLast4).toBe(phone.slice(-4));

    // No plaintext phone number or OTP code at rest.
    const { rows } = await pool.query<Record<string, unknown>>(
      "SELECT * FROM member_otp_challenges WHERE id = $1",
      [otp.body.challengeId],
    );
    const row = rows[0]!;
    expect(row.code_hash).not.toBe(otp.code);
    expect(String(row.code_hash)).toHaveLength(64);
    expect(JSON.stringify(row)).not.toContain(phone);
    expect(JSON.stringify(row)).not.toContain(otp.code);

    const verified = await verifyOtp(otp.body.challengeId, otp.code);
    expect(verified.statusCode).toBe(200);
    const session = verified.json() as { token: string; scope: string; memberIds: string[] };
    expect(session.scope).toBe("member_read");
    expect(session.memberIds).toHaveLength(1);

    const me = await app.inject({
      method: "GET",
      url: "/v1/member-auth/me",
      headers: { authorization: `Bearer ${session.token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ scope: "member_read", payoutBlocked: false });

    const allocations = await app.inject({
      method: "GET",
      url: "/v1/member-auth/allocations",
      headers: { authorization: `Bearer ${session.token}` },
    });
    expect(allocations.statusCode).toBe(200);
    const list = (allocations.json() as { allocations: { contractId: string; shareBps: number }[] }).allocations;
    expect(list).toContainEqual(expect.objectContaining({ contractId, shareBps: 2_500 }));
  });

  it("refuses a replayed OTP after it has been consumed", async () => {
    const phone = uniquePhone();
    const otp = await requestOtp(phone);
    expect((await verifyOtp(otp.body.challengeId, otp.code)).statusCode).toBe(200);
    const replay = await verifyOtp(otp.body.challengeId, otp.code);
    expect(replay.statusCode).toBe(401);
    expect(replay.json().message).toMatch(/already been used/i);
  });

  it("refuses an expired OTP", async () => {
    const phone = uniquePhone();
    const otp = await requestOtp(phone);
    await pool.query(
      "UPDATE member_otp_challenges SET expires_at = now() - interval '1 minute' WHERE id = $1",
      [otp.body.challengeId],
    );
    const expired = await verifyOtp(otp.body.challengeId, otp.code);
    expect(expired.statusCode).toBe(401);
    expect(expired.json().message).toMatch(/expired/i);
  });

  it("caps brute-force attempts and refuses the correct code afterwards", async () => {
    const phone = uniquePhone();
    const otp = await requestOtp(phone);
    const wrong = otp.code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i++) {
      const attempt = await verifyOtp(otp.body.challengeId, wrong);
      expect(attempt.statusCode).toBe(401);
    }
    const fifth = await verifyOtp(otp.body.challengeId, wrong);
    expect(fifth.statusCode).toBe(429);
    const correctAfterCap = await verifyOtp(otp.body.challengeId, otp.code);
    expect(correctAfterCap.statusCode).toBe(429);
  });

  it("rate-limits OTP requests per phone (resend cooldown and per-window cap)", async () => {
    const phone = uniquePhone();
    const first = await requestOtp(phone);
    expect(first.status).toBe(200);
    const second = await requestOtp(phone);
    expect(second.status).toBe(429);
    expect(second.body.message).toMatch(/wait/i);

    const cappedPhone = uniquePhone();
    const phoneHash = memberPhoneHash(cappedPhone);
    for (let i = 0; i < 5; i++) {
      await pool.query(
        `INSERT INTO member_otp_challenges
           (phone_hash, code_hash, code_salt, expires_at, created_at)
         VALUES ($1, $2, $3, now() + interval '5 minutes', now() - interval '2 minutes')`,
        [phoneHash, "a".repeat(64), "b".repeat(64)],
      );
    }
    const capped = await requestOtp(cappedPhone);
    expect(capped.status).toBe(429);
    expect(capped.body.message).toMatch(/too many/i);
  });

  it("flags a recent provider SIM-swap signal and blocks payout-affecting actions", async () => {
    const phone = uniquePhone();
    provider.nextSignal = { swappedRecently: true };
    try {
      const otp = await requestOtp(phone);
      const verified = await verifyOtp(otp.body.challengeId, otp.code);
      expect(verified.statusCode).toBe(200);
      const session = verified.json() as { token: string; payoutBlocked: boolean; payoutBlockedReason?: string };
      expect(session.payoutBlocked).toBe(true);
      expect(session.payoutBlockedReason).toBe("sim_swap_signal");

      const payout = await app.inject({
        method: "POST",
        url: "/v1/payouts/claim/not-a-real-token/choice",
        headers: { authorization: `Bearer ${session.token}` },
        payload: { choice: "cash_out" },
      });
      expect(payout.statusCode).toBe(403);
      expect(payout.json().message).toMatch(/SIM-swap/i);
    } finally {
      provider.nextSignal = null;
    }
  });

  it("blocks payout-affecting actions during the cool-down after a phone change", async () => {
    const phone = uniquePhone();
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await recordMemberPhoneChange(`+${phone}`, { changedAt: twoDaysAgo, source: "user" });

    const otp = await requestOtp(phone);
    const verified = await verifyOtp(otp.body.challengeId, otp.code);
    expect(verified.statusCode).toBe(200);
    const session = verified.json() as { token: string; payoutBlocked: boolean; payoutBlockedReason?: string };
    expect(session.payoutBlocked).toBe(true);
    expect(session.payoutBlockedReason).toBe("phone_change_cool_down");

    const payout = await app.inject({
      method: "POST",
      url: "/v1/payouts/claim/not-a-real-token/choice",
      headers: { authorization: `Bearer ${session.token}` },
      payload: { choice: "cash_out" },
    });
    expect(payout.statusCode).toBe(403);
  });

  it("allows payouts once the phone-change cool-down has passed", async () => {
    const phone = uniquePhone();
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await recordMemberPhoneChange(`+${phone}`, { changedAt: thirtyDaysAgo, source: "user" });

    const otp = await requestOtp(phone);
    const verified = await verifyOtp(otp.body.challengeId, otp.code);
    expect(verified.statusCode).toBe(200);
    expect((verified.json() as { payoutBlocked: boolean }).payoutBlocked).toBe(false);
  });

  it("rejects malformed OTP requests and invalid session tokens", async () => {
    const badPhone = await app.inject({
      method: "POST",
      url: "/v1/member-auth/otp",
      payload: { phoneNumber: "not-a-phone" },
    });
    expect(badPhone.statusCode).toBe(400);

    const badChallenge = await app.inject({
      method: "POST",
      url: "/v1/member-auth/verify",
      payload: { challengeId: "nope", code: "123456" },
    });
    expect(badChallenge.statusCode).toBe(400);

    const noSession = await app.inject({ method: "GET", url: "/v1/member-auth/me" });
    expect(noSession.statusCode).toBe(401);
  });
});
