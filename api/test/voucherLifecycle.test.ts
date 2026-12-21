import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { buildServer } from "../src/server.js";
import { pool } from "../src/db/pool.js";
import {
  expireVouchers,
  hashVoucherCode,
  reverseVoucher,
  sendVoucherExpiryReminders,
} from "../src/db/vouchers.js";
import type { SmsProvider } from "../src/sms/provider.js";

const OPERATOR_KEY = "test-operator-key-0123456789abcdef";
let app: FastifyInstance;

beforeAll(async () => {
  process.env.OPERATOR_API_KEY = OPERATOR_KEY;
  app = await buildServer();
});

afterAll(async () => {
  await app.close();
});

afterEach(() => vi.restoreAllMocks());

class CaptureProvider implements SmsProvider {
  readonly name = "capture";
  sent: { to: string; text: string }[] = [];
  async send(to: string, text: string) {
    this.sent.push({ to, text });
    return { messageId: `m-${this.sent.length}` };
  }
}

async function seedMember(contractId: string, phone = "08012345678"): Promise<string> {
  const memberHash = randomBytes(32).toString("hex");
  await pool.query(
    `INSERT INTO allocation_members (contract_id, phone_number, share_bps, salt, member_hash)
     VALUES ($1, $2, 10000, 'salt', $3)`,
    [contractId, phone, memberHash],
  );
  return memberHash;
}

async function seedBatch(contractId: string, tranche: number, released: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO voucher_batches (contract_id, tranche, total_amount, released_amount)
     VALUES ($1, $2, $3, $3) RETURNING id`,
    [contractId, tranche, released],
  );
  return rows[0]!.id;
}

async function seedVoucher(
  batchId: string,
  opts: {
    value: string;
    expiresAt: Date;
    status?: "issued" | "redeemed" | "expired" | "void";
    memberHash?: string | null;
    code?: string;
  },
): Promise<{ id: string; code: string }> {
  const code = opts.code ?? randomBytes(8).toString("hex").toUpperCase();
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO vouchers (batch_id, member_hash, code_hash, value, category, status, expires_at)
     VALUES ($1, $2, $3, $4, 'seed', $5, $6) RETURNING id`,
    [batchId, opts.memberHash ?? null, hashVoucherCode(code), opts.value, opts.status ?? "issued", opts.expiresAt],
  );
  return { id: rows[0]!.id, code };
}

describe("voucher expiry, reversal and return-to-cooperative (#529)", () => {
  it("sends reminders inside the N-day boundary, then expires at the boundary and credits value back exactly once", async () => {
    const contractId = `C${randomBytes(16).toString("hex").toUpperCase()}`;
    const now = new Date("2026-12-21T12:00:00.000Z");
    const memberHash = await seedMember(contractId);
    const batchId = await seedBatch(contractId, 1, "500");

    const exactNow = await seedVoucher(batchId, { value: "100", expiresAt: now, memberHash });
    const beforeNow = await seedVoucher(batchId, { value: "100", expiresAt: new Date(now.getTime() - 1000), memberHash });
    const withinWindow = await seedVoucher(batchId, {
      value: "100",
      expiresAt: new Date(now.getTime() + 6 * 86_400_000),
      memberHash,
    });
    const exactWindow = await seedVoucher(batchId, {
      value: "100",
      expiresAt: new Date(now.getTime() + 7 * 86_400_000),
      memberHash,
    });
    const outsideWindow = await seedVoucher(batchId, {
      value: "100",
      expiresAt: new Date(now.getTime() + 7 * 86_400_000 + 1000),
      memberHash,
    });

    const provider = new CaptureProvider();
    const reminders = await sendVoucherExpiryReminders({ provider, now, reminderDays: 7 });
    expect(reminders).toEqual({ reminded: 2, skipped: 0, failed: 0 });
    expect(provider.sent).toHaveLength(2);
    expect(provider.sent[0]!.text).toMatch(/expires on/);
    // A second run does not remind the same vouchers again.
    expect(await sendVoucherExpiryReminders({ provider, now, reminderDays: 7 })).toEqual({
      reminded: 0,
      skipped: 0,
      failed: 0,
    });

    expect(await expireVouchers({ now })).toMatchObject({ expiredCount: 2, expiredValue: "200" });
    // Boundary: expires_at == now is expired, expires_at > now is not.
    const { rows: states } = await pool.query<{ id: string; status: string }>(
      "SELECT id, status FROM vouchers WHERE batch_id = $1",
      [batchId],
    );
    const statusById = new Map(states.map((r) => [r.id, r.status]));
    expect(statusById.get(exactNow.id)).toBe("expired");
    expect(statusById.get(beforeNow.id)).toBe("expired");
    expect(statusById.get(withinWindow.id)).toBe("issued");
    expect(statusById.get(exactWindow.id)).toBe("issued");
    expect(statusById.get(outsideWindow.id)).toBe("issued");

    const { rows: batch } = await pool.query<{ returned_amount: string }>(
      "SELECT returned_amount FROM voucher_batches WHERE id = $1",
      [batchId],
    );
    expect(batch[0]!.returned_amount).toBe("200");
    // Idempotent: a second expiry run credits nothing more.
    expect(await expireVouchers({ now })).toMatchObject({ expiredCount: 0, expiredValue: "0" });
    const { rows: batchAgain } = await pool.query<{ returned_amount: string }>(
      "SELECT returned_amount FROM voucher_batches WHERE id = $1",
      [batchId],
    );
    expect(batchAgain[0]!.returned_amount).toBe("200");

    // Value conservation across issue -> expire -> credit.
    const { rows: sums } = await pool.query<{
      total: string;
      active: string;
      returned: string;
      returns: string;
    }>(
      `SELECT
         (SELECT COALESCE(sum(value), 0)::text FROM vouchers WHERE batch_id = $1) AS total,
         (SELECT COALESCE(sum(value), 0)::text FROM vouchers WHERE batch_id = $1 AND status IN ('issued', 'redeemed')) AS active,
         (SELECT returned_amount::text FROM voucher_batches WHERE id = $1) AS returned,
         (SELECT COALESCE(sum(amount), 0)::text FROM voucher_returns WHERE batch_id = $1) AS returns`,
      [batchId],
    );
    const row = sums[0]!;
    expect(BigInt(row.active) + BigInt(row.returned)).toBe(BigInt(row.total));
    expect(row.returned).toBe(row.returns);
    expect(row.total).toBe("500");
  });

  it("handles a failed reminder without marking it sent so the next run retries", async () => {
    const contractId = `C${randomBytes(16).toString("hex").toUpperCase()}`;
    const now = new Date("2026-12-21T12:00:00.000Z");
    const memberHash = await seedMember(contractId);
    const batchId = await seedBatch(contractId, 2, "100");
    const v = await seedVoucher(batchId, {
      value: "100",
      expiresAt: new Date(now.getTime() + 2 * 86_400_000),
      memberHash,
    });
    const failing: SmsProvider = {
      name: "fail",
      async send() {
        throw new Error("gateway down");
      },
    };
    expect(await sendVoucherExpiryReminders({ provider: failing, now, reminderDays: 7 })).toEqual({
      reminded: 0,
      skipped: 0,
      failed: 1,
    });
    const { rows } = await pool.query<{ reminder_sent_at: Date | null }>(
      "SELECT reminder_sent_at FROM vouchers WHERE id = $1",
      [v.id],
    );
    expect(rows[0]!.reminder_sent_at).toBeNull();

    const provider = new CaptureProvider();
    expect(await sendVoucherExpiryReminders({ provider, now, reminderDays: 7 })).toEqual({
      reminded: 1,
      skipped: 0,
      failed: 0,
    });
  });

  it("manually reverses a wrong issuance with reason and audit, returning value to the cooperative once", async () => {
    const contractId = `C${randomBytes(16).toString("hex").toUpperCase()}`;
    const batchId = await seedBatch(contractId, 1, "300");
    const v = await seedVoucher(batchId, { value: "100", expiresAt: new Date(Date.now() + 86_400_000) });
    const redeemed = await seedVoucher(batchId, {
      value: "100",
      expiresAt: new Date(Date.now() + 86_400_000),
      status: "redeemed",
    });

    const denied = await app.inject({
      method: "POST",
      url: `/v1/vouchers/${v.id}/reverse`,
      payload: { reason: "wrong member" },
    });
    expect(denied.statusCode).toBe(403);

    const res = await app.inject({
      method: "POST",
      url: `/v1/vouchers/${v.id}/reverse`,
      headers: { "x-operator-key": OPERATOR_KEY, "x-operator-actor": "op-alice" },
      payload: { reason: "wrong member" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      voucher: { id: v.id, status: "void", reversal_reason: "wrong member", reversed_by: "op-alice" },
      returned: { reason: "reversed", amount: "100", actor: "op-alice", detail: "wrong member" },
    });

    const { rows: batch } = await pool.query<{ returned_amount: string }>(
      "SELECT returned_amount FROM voucher_batches WHERE id = $1",
      [batchId],
    );
    expect(batch[0]!.returned_amount).toBe("100");

    // Reversing again or reversing an already-redeemed voucher is a conflict.
    const again = await app.inject({
      method: "POST",
      url: `/v1/vouchers/${v.id}/reverse`,
      headers: { "x-operator-key": OPERATOR_KEY },
      payload: { reason: "duplicate" },
    });
    expect(again.statusCode).toBe(409);
    const redeemedRes = await app.inject({
      method: "POST",
      url: `/v1/vouchers/${redeemed.id}/reverse`,
      headers: { "x-operator-key": OPERATOR_KEY },
      payload: { reason: "too late" },
    });
    expect(redeemedRes.statusCode).toBe(409);

    const missingReason = await reverseVoucher({ voucherId: v.id, reason: " " }).catch((err: Error) => err);
    expect(missingReason).toBeInstanceOf(Error);
  });
});
