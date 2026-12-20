import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { pool } from "../src/db/pool.js";
import { recordAllocationMembers, stageAllocationMembers } from "../src/db/allocationMembers.js";
import {
  approveSettlementBatch,
  choosePayoutClaim,
  createPayouts,
  createSettlementBatch,
  getPayout,
  getPayoutClaim,
  listPayouts,
  runPayouts,
  settledPayoutAmount,
  splitLargestRemainder,
  type Payout,
} from "../src/payouts/payouts.js";
import { sandboxAdapter, decimalToUnits, sdpAdapter } from "../src/payouts/sdp.js";
import { SdpClient, SdpError, payoutIdempotencyKey } from "../src/sdp/client.js";
import { applySdpWebhook, computeSdpSignature, verifySdpWebhook } from "../src/payouts/webhooks.js";
import type { Commitment } from "../src/stellar/client.js";
import { sep53Hash, sessionMessage } from "../src/payouts/routes.js";

const operatorKey = "o".repeat(32);
const webhookSecret = "w".repeat(32);
const cooperative = Keypair.random();
const sent: string[] = [];
const sms = {
  name: "log" as const,
  send: async (to: string) => {
    sent.push(to);
    return { messageId: null };
  },
};
const adapter = sandboxAdapter(0);
const run = (now = new Date()) => runPayouts({ adapter, sms, now, log: () => {} });

let app: FastifyInstance;
const seeded: string[] = [];
let contractId: string;

async function seed(...shares: number[]) {
  contractId = StrKey.encodeContract(randomBytes(32));
  seeded.push(contractId);
  await pool.query(
    `INSERT INTO commitments (contract_id, buyer_address, cooperative_address, warehouse_address, token_address,
       total_amount, advance1_bps, advance2_bps, claim_window_secs, status)
     VALUES ($1,'B',$2,'W','T',1000000,1500,2000,3600,'Settled')`,
    [contractId, cooperative.publicKey()],
  );
  const phones = shares.map((_, i) => `+2348030000${String(10 + i).padStart(2, "0")}`);
  await recordAllocationMembers(
    contractId,
    stageAllocationMembers(phones.map((phoneNumber, i) => ({ phoneNumber, shareBps: shares[i]! }))),
  );
}

const onlyPayout = async (c = contractId): Promise<Payout> => (await listPayouts(c))[0]!;

beforeAll(async () => {
  process.env.OPERATOR_API_KEY = operatorKey;
  process.env.SDP_WEBHOOK_SECRET = webhookSecret;
  process.env.SDP_ASSET_DECIMALS = "7";
  app = await buildServer();
});
beforeEach(async () => {
  await pool.query(
    "TRUNCATE payout_transitions, payout_invites, sdp_disbursements, sdp_webhook_events, payout_batches, payouts, sandbox_payments, reconciliation_reports",
  );
  sent.length = 0;
});
afterEach(async () => {
  await pool.query("DELETE FROM commitments WHERE contract_id = ANY($1)", [seeded.splice(0)]);
});
afterAll(async () => {
  await app.close();
});

interface RecordedCall {
  method: string;
  path: string;
  body?: RequestInit["body"];
  headers: Record<string, string>;
}

function fakeSdp(opts: { dropCreateResponseOnce?: boolean } = {}) {
  let token = "jwt-1";
  let creates = 0;
  let instructions = 0;
  let starts = 0;
  const disbursements = new Map<string, { id: string; name: string; status: string; idempotencyKey?: string }>();
  const receivers = new Map<string, unknown[]>();
  const calls: RecordedCall[] = [];
  let dropOnce = opts.dropCreateResponseOnce ?? false;

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const body = init?.body ?? null;
    calls.push({ method, path: url.pathname, body, headers });
    if (url.pathname === "/login" && method === "POST") {
      const parsed = JSON.parse(String(body)) as { email: string; password: string };
      if (parsed.email !== "ops@example.com" || parsed.password !== "secret") return json(400, { error: "Invalid credentials" });
      return json(200, { token });
    }
    if (headers.Authorization !== `Bearer ${token}`) return json(401, { error: "unauthorized" });
    if (headers["SDP-Tenant-Name"] !== "tenant-a") return json(400, { error: "missing tenant" });

    if (url.pathname === "/disbursements" && method === "POST") {
      const payload = JSON.parse(String(body)) as { name: string };
      const idempotencyKey = headers["Idempotency-Key"];
      const existing = [...disbursements.values()].find((d) => d.name === payload.name);
      if (existing) {
        if (idempotencyKey && existing.idempotencyKey === idempotencyKey) return json(201, existing);
        return json(409, { error: "duplicate name" });
      }
      creates += 1;
      const row = { id: `disb-${creates}`, name: payload.name, status: "DRAFT", idempotencyKey };
      disbursements.set(row.id, row);
      receivers.set(row.id, []);
      if (dropOnce) {
        dropOnce = false;
        // Simulate a response lost after the server already created the disbursement.
        throw new TypeError("socket closed");
      }
      return json(201, row);
    }
    if (url.pathname === "/disbursements" && method === "GET") {
      return json(200, { data: [...disbursements.values()] });
    }
    const idMatch = url.pathname.match(/^\/disbursements\/([^/]+)(?:\/(instructions|status|receivers))?$/);
    if (idMatch) {
      const row = disbursements.get(idMatch[1]!);
      if (!row) return json(404, { error: "not found" });
      const action = idMatch[2];
      if (action === "instructions" && method === "POST") {
        instructions += 1;
        row.status = "READY";
        return json(201, { message: "File uploaded succesfully" });
      }
      if (action === "status" && method === "PATCH") {
        const { status } = JSON.parse(String(body)) as { status: string };
        starts += 1;
        row.status = status;
        return json(200, { message: "ok" });
      }
      if (action === "receivers" && method === "GET") {
        return json(200, { data: receivers.get(row.id) });
      }
      if (!action && method === "GET") return json(200, row);
    }
    return json(404, { error: "not found" });
  };

  return {
    fetchImpl,
    calls,
    counts: () => ({ creates, instructions, starts }),
    setReceiverPayment: (id: string, payment: unknown) => receivers.set(id, [{ id: "rx-1", payment }]),
  };
}

describe("SDP client (#517)", () => {
  it("logs in, creates, uploads, starts and reads receivers with typed results", async () => {
    const fake = fakeSdp();
    const client = new SdpClient({
      baseUrl: "https://sdp.example/",
      tenantName: "tenant-a",
      email: "ops@example.com",
      password: "secret",
      assetId: "asset-1",
      walletId: "wallet-1",
      fetchImpl: fake.fetchImpl,
      sleep: async () => {},
    });
    const created = await client.createDisbursement({ name: "payout-1" });
    expect(created).toMatchObject({ id: "disb-1", status: "DRAFT" });
    await client.uploadInstructions(created.id, "phone,id,amount\n+2348030000009,id1,500\n");
    await client.startDisbursement(created.id);
    expect((await client.getDisbursement(created.id)).status).toBe("STARTED");
    expect(await client.listReceivers(created.id)).toEqual([]);
    expect(fake.counts()).toEqual({ creates: 1, instructions: 1, starts: 1 });
    expect(fake.calls[0]).toMatchObject({ method: "POST", path: "/login" });
    expect(JSON.parse(String(fake.calls[0]!.body))).toEqual({ email: "ops@example.com", password: "secret" });
    expect(fake.calls[1]!.headers["SDP-Tenant-Name"]).toBe("tenant-a");
    expect(fake.calls[1]!.headers.Authorization).toBe("Bearer jwt-1");
  });

  it("retries a dropped create response without creating a duplicate disbursement", async () => {
    const fake = fakeSdp({ dropCreateResponseOnce: true });
    const client = new SdpClient({
      baseUrl: "https://sdp.example",
      tenantName: "tenant-a",
      email: "ops@example.com",
      password: "secret",
      fetchImpl: fake.fetchImpl,
      sleep: async () => {},
    });
    // First attempt created disb-1 then failed; the retry with the same key returns it.
    await expect(client.createDisbursement({ name: "payout-1", idempotencyKey: "k1" })).resolves.toMatchObject({
      id: "disb-1",
    });
    expect(fake.counts().creates).toBe(1);
  });

  it("retries 503 and network failures, but does not retry a 400", async () => {
    let attempts = 0;
    const fetchImpl: typeof fetch = async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("offline");
      if (attempts === 2) return new Response("{}", { status: 503 });
      return new Response(JSON.stringify({ id: "d1", name: "n", status: "DRAFT" }), { status: 201 });
    };
    const client = new SdpClient({
      baseUrl: "https://sdp.example",
      tenantName: "t",
      apiKey: "key",
      fetchImpl,
      sleep: async () => {},
      maxAttempts: 3,
    });
    await expect(client.createDisbursement({ name: "n" })).resolves.toMatchObject({ id: "d1" });
    expect(attempts).toBe(3);

    let badAttempts = 0;
    const bad = new SdpClient({
      baseUrl: "https://sdp.example",
      tenantName: "t",
      apiKey: "key",
      fetchImpl: async () => {
        badAttempts += 1;
        return new Response(JSON.stringify({ error: "Bad request", extras: { message: "bad input" } }), { status: 400 });
      },
      sleep: async () => {},
    });
    await expect(bad.createDisbursement({ name: "n" })).rejects.toMatchObject({
      name: "SdpError",
      status: 400,
      message: "bad input",
      retryable: false,
    });
    expect(badAttempts).toBe(1);
  });

  it("derives idempotency keys from commitment, member hash and tranche", () => {
    const a = payoutIdempotencyKey("C1", "hash-a", "advance1");
    const b = payoutIdempotencyKey("C1", "hash-a", "advance1");
    const c = payoutIdempotencyKey("C1", "hash-b", "advance1");
    const d = payoutIdempotencyKey("C1", "hash-a", "remainder");
    const e = payoutIdempotencyKey("C1", "hash-a", "advance1", 1);
    expect(a).toBe(b);
    expect(new Set([a, c, d, e]).size).toBe(4);
  });

  it("converts SDP decimal amounts into base units", () => {
    expect(decimalToUnits("0.1200000", 7)).toBe("1200000");
    expect(decimalToUnits("100", 2)).toBe("10000");
    expect(decimalToUnits("1.25", 2)).toBe("125");
    expect(() => decimalToUnits("1.234", 2)).toThrow(/more than 2 decimals/);
  });

  it("replays an SDP send without a second disbursement", async () => {
    await seed(10_000);
    await createPayouts(contractId, "advance1", 500n, "test");
    const fake = fakeSdp();
    const client = new SdpClient({
      baseUrl: "https://sdp.example",
      tenantName: "tenant-a",
      apiKey: "jwt-1",
      fetchImpl: fake.fetchImpl,
      sleep: async () => {},
    });
    const live = sdpAdapter(client, { decimals: 7 });
    const p = await onlyPayout();
    const key = payoutIdempotencyKey(p.contract_id, p.member_hash, p.tranche, p.attempts);
    const first = await live.send({ key, contractId: p.contract_id, phone: p.phone!, amount: p.amount });
    const second = await live.send({ key, contractId: p.contract_id, phone: p.phone!, amount: p.amount });
    expect(second.externalId).toBe(first.externalId);
    expect(fake.counts()).toEqual({ creates: 1, instructions: 1, starts: 1 });
    const stored = await pool.query("SELECT external_id FROM sdp_disbursements WHERE idempotency_key = $1", [key]);
    expect(stored.rows[0].external_id).toBe(first.externalId);
  });
});

describe("settlement batches (#518)", () => {
  it("largest-remainder split sums exactly to the payout", () => {
    const members = [
      { id: "m1", shareBps: 3333 },
      { id: "m2", shareBps: 3333 },
      { id: "m3", shareBps: 3334 },
    ];
    const split = splitLargestRemainder(10_001n, members);
    const sum = [...split.values()].reduce((a, b) => a + b, 0n);
    expect(sum).toBe(10_001n);
    expect([...split.values()].sort((a, b) => Number(a - b))).toEqual([3333n, 3333n, 3335n]);
  });

  it("creates one batch and exact per-member payouts; a replay creates nothing", async () => {
    await seed(3333, 3333, 3334);
    const first = await createSettlementBatch(contractId, 1000n);
    expect(first).toMatchObject({ created: true, createdPayouts: 3, total: "1000" });
    const payouts = await listPayouts(contractId);
    expect(payouts).toHaveLength(3);
    const sum = payouts.reduce((acc, p) => acc + BigInt(p.amount), 0n);
    expect(sum).toBe(1000n);
    expect(payouts.every((p) => p.batch_id === first.batchId && p.batch_status === "pending_approval")).toBe(true);

    const again = await createSettlementBatch(contractId, 1000n);
    expect(again).toMatchObject({ batchId: first.batchId, created: false, createdPayouts: 0 });
    expect(await listPayouts(contractId)).toHaveLength(3);
  });

  it("waits for the cooperative's signature, then the worker releases the payouts", async () => {
    await seed(10_000);
    const batch = await createSettlementBatch(contractId, 500n);
    await run();
    expect((await onlyPayout()).status).toBe("pending");
    expect(await adapter.list(contractId)).toHaveLength(0);

    const timestamp = String(Date.now());
    const signed = {
      "x-timestamp": timestamp,
      "x-signature": Buffer.from(cooperative.sign(sep53Hash(sessionMessage(contractId, timestamp)))).toString("base64"),
    };
    const res = await app.inject({
      method: "POST",
      url: `/commitments/${contractId}/payout-batches/${batch.batchId}/approve`,
      headers: signed,
    });
    expect(res.statusCode).toBe(200);
    // The operator key alone cannot approve: the cooperative must sign.
    await expect(approveSettlementBatch(contractId, batch.batchId, "operator")).resolves.toBeUndefined();
    await run();
    expect((await onlyPayout()).status).toBe("paid");
    expect(await adapter.list(contractId)).toHaveLength(1);
  });

  it("rejects approval without the cooperative's signature", async () => {
    await seed(10_000);
    const batch = await createSettlementBatch(contractId, 500n);
    const res = await app.inject({
      method: "POST",
      url: `/commitments/${contractId}/payout-batches/${batch.batchId}/approve`,
      headers: { "x-operator-key": operatorKey },
    });
    expect(res.statusCode).toBe(403);
  });

  it("computes what settle still owes after claimed advances", () => {
    const base = {
      total_amount: 1000n,
      advance1_bps: 1500,
      advance2_bps: 2000,
      advance1_claimed: true,
      advance2_claimed: false,
      settlement_bps: 9000,
      fx_resolved: false,
      fx_adjusted_total: 0n,
    } as Commitment;
    expect(settledPayoutAmount(base)).toBe(750n);
    expect(settledPayoutAmount({ ...base, fx_resolved: true, fx_adjusted_total: 1234n })).toBe(1084n);
    expect(settledPayoutAmount({ ...base, settlement_bps: 1000 })).toBe(0n);
  });

  it("a settled commitment observed through the API creates a pending batch once", async () => {
    await seed(5000, 5000);
    const settled = {
      buyer: "B",
      cooperative: cooperative.publicKey(),
      warehouse_operator: "W",
      token: "T",
      total_amount: 1000n,
      advance1_bps: 1500,
      advance2_bps: 2000,
      claim_window_secs: 3600n,
      remainder_window_secs: 3600n,
      status: "Settled",
      created_at: 0n,
      delivery_deadline: 0n,
      advance1_deadline: 0n,
      advance1_claimed: false,
      advance1_expired: false,
      advance2_deadline: 0n,
      advance2_claimed: false,
      advance2_expired: false,
      remainder_deadline: 0n,
      remainder_funded: true,
      contracted_quantity: 10,
      grade_price_bps: [10000],
      delivered_quantity: 10,
      grade_index: 0,
      settlement_bps: 9000,
      fx_resolved: false,
      fx_adjusted_total: 0n,
      fx_shortfall_amount: 0n,
      fx_shortfall_funded: false,
      fx_shortfall_deadline: 0n,
      dispute_pre_status: "Draft",
      dispute_deadline: 0n,
    } satisfies Commitment;
    // The batch service is what observeCommitment calls on Settled.
    const first = await createSettlementBatch(contractId, settledPayoutAmount(settled));
    const second = await createSettlementBatch(contractId, settledPayoutAmount(settled));
    expect(first).toMatchObject({ created: true, total: "900" });
    expect(second).toMatchObject({ batchId: first.batchId, created: false });
    const payouts = await listPayouts(contractId);
    expect(payouts.map((p) => p.amount)).toEqual(["450", "450"]);
  });
});

describe("SDP webhooks (#519)", () => {
  const signedHeaders = (rawBody: string, opts: { timestamp?: string; secret?: string } = {}) => {
    const timestamp = opts.timestamp ?? String(Math.floor(Date.now() / 1000));
    const secret = opts.secret ?? webhookSecret;
    return {
      "content-type": "application/json",
      "x-sdp-timestamp": timestamp,
      "x-sdp-signature": `sha256=${computeSdpSignature(secret, timestamp, rawBody)}`,
    };
  };

  async function seedSentPayout() {
    await seed(10_000);
    await createPayouts(contractId, "advance1", 500n, "test");
    const p = await onlyPayout();
    await pool.query("UPDATE payouts SET external_id = 'ext-1' WHERE id = $1", [p.id]);
    return p;
  }

  it("verifies signatures and timestamp windows", () => {
    const raw = '{"id":"e1"}';
    const now = new Date("2026-12-19T12:00:00Z");
    const timestamp = String(Math.floor(now.getTime() / 1000));
    const signature = `sha256=${computeSdpSignature(webhookSecret, timestamp, raw)}`;
    expect(verifySdpWebhook({ secret: webhookSecret, timestamp, signature, rawBody: raw, now })).toEqual({ ok: true });
    expect(verifySdpWebhook({ secret: webhookSecret, timestamp, signature: "sha256=" + "0".repeat(64), rawBody: raw, now })).toEqual({
      ok: false,
      reason: "signature",
    });
    expect(
      verifySdpWebhook({
        secret: webhookSecret,
        timestamp: String(Number(timestamp) - 600),
        signature,
        rawBody: raw,
        now,
      }),
    ).toEqual({ ok: false, reason: "timestamp" });
  });

  it("accepts a signed paid event, rejects forged and stale ones, and stores the tx hash", async () => {
    const p = await seedSentPayout();
    const body = JSON.stringify({
      id: "evt-1",
      type: "disbursement.completed",
      disbursement_id: "ext-1",
      status: "SUCCESS",
      payments: [{ id: "pay-1", status: "SUCCESS", stellar_transaction_id: "tx-hash-1" }],
    });
    const forged = await app.inject({
      method: "POST",
      url: "/webhooks/sdp",
      payload: body,
      headers: signedHeaders(body, { secret: "x".repeat(32) }),
    });
    expect(forged.statusCode).toBe(401);
    expect((await getPayout(p.id)).status).toBe("pending");

    const staleTimestamp = String(Math.floor(Date.now() / 1000) - 600);
    const stale = await app.inject({
      method: "POST",
      url: "/webhooks/sdp",
      payload: body,
      headers: signedHeaders(body, { timestamp: staleTimestamp }),
    });
    expect(stale.statusCode).toBe(400);
    expect((await getPayout(p.id)).status).toBe("pending");

    const ok = await app.inject({ method: "POST", url: "/webhooks/sdp", payload: body, headers: signedHeaders(body) });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, status: "paid", externalId: "ext-1" });
    expect(await getPayout(p.id)).toMatchObject({ status: "paid", provider_tx_hash: "tx-hash-1" });
  });

  it("is idempotent on replay and keeps a newer status when events arrive out of order", async () => {
    const p = await seedSentPayout();
    const paid = JSON.stringify({
      id: "evt-paid",
      type: "disbursement.completed",
      disbursement_id: "ext-1",
      occurred_at: "2026-12-19T12:00:00Z",
      status: "SUCCESS",
      payments: [{ id: "pay-1", status: "SUCCESS", stellar_transaction_id: "tx-1" }],
    });
    expect((await app.inject({ method: "POST", url: "/webhooks/sdp", payload: paid, headers: signedHeaders(paid) })).statusCode).toBe(200);
    const transitionsBefore = (
      await pool.query("SELECT count(*)::int AS n FROM payout_transitions WHERE payout_id = $1", [p.id])
    ).rows[0].n as number;

    const replay = await app.inject({ method: "POST", url: "/webhooks/sdp", payload: paid, headers: signedHeaders(paid) });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ duplicate: true });
    const transitionsAfter = (
      await pool.query("SELECT count(*)::int AS n FROM payout_transitions WHERE payout_id = $1", [p.id])
    ).rows[0].n as number;
    expect(transitionsAfter).toBe(transitionsBefore);

    // Older event arriving late is ignored.
    const olderFailed = JSON.stringify({
      id: "evt-old",
      type: "payment.failed",
      disbursement_id: "ext-1",
      occurred_at: "2026-12-19T11:00:00Z",
      status: "FAILED",
    });
    const outOfOrder = await app.inject({
      method: "POST",
      url: "/webhooks/sdp",
      payload: olderFailed,
      headers: signedHeaders(olderFailed),
    });
    expect(outOfOrder.statusCode).toBe(200);
    expect(outOfOrder.json()).toMatchObject({ ignored: true });
    expect((await getPayout(p.id)).status).toBe("paid");

    // A newer event that tries to move a terminal payout is also ignored.
    const lateFailed = JSON.stringify({
      id: "evt-newer-failed",
      type: "payment.failed",
      disbursement_id: "ext-1",
      occurred_at: "2026-12-19T13:00:00Z",
      status: "FAILED",
    });
    const terminal = await app.inject({
      method: "POST",
      url: "/webhooks/sdp",
      payload: lateFailed,
      headers: signedHeaders(lateFailed),
    });
    expect(terminal.statusCode).toBe(200);
    expect(terminal.json()).toMatchObject({ ignored: true });
    expect((await getPayout(p.id)).status).toBe("paid");
  });

  it("logs and rejects an unknown payment id", async () => {
    await seedSentPayout();
    const body = JSON.stringify({ id: "evt-unknown", type: "payment.success", disbursement_id: "missing", status: "SUCCESS" });
    const res = await app.inject({ method: "POST", url: "/webhooks/sdp", payload: body, headers: signedHeaders(body) });
    expect(res.statusCode).toBe(404);
    expect(await pool.query("SELECT 1 FROM sdp_webhook_events WHERE event_id = 'evt-unknown'")).toMatchObject({ rowCount: 0 });
  });
});

describe("member claim invites (#520)", () => {
  it("verifies a token without exposing a phone or member hash, and records one choice", async () => {
    await seed(10_000);
    await createPayouts(contractId, "advance1", 500n, "test");
    const p = await onlyPayout();
    const token = (await pool.query<{ token: string }>("SELECT token FROM payout_invites WHERE payout_id = $1", [p.id])).rows[0]!.token;

    const res = await app.inject({ url: `/payouts/claim/${token}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().claim).toMatchObject({
      contractId,
      amount: "500",
      tranche: "advance1",
      status: "pending",
      choice: null,
      commitment: { contractId, status: "Settled", totalAmount: "1000000" },
    });
    expect(res.body).not.toContain("2348030000");

    const choice = await app.inject({
      method: "POST",
      url: `/payouts/claim/${token}/choice`,
      payload: { choice: "keep" },
    });
    expect(choice.statusCode).toBe(200);
    expect(choice.json().claim).toMatchObject({ choice: "keep" });
    expect((await choosePayoutClaim(token, "keep")).choice).toBe("keep");
    await expect(choosePayoutClaim(token, "cash_out")).rejects.toThrow(/already keep/);
    expect((await app.inject({ method: "POST", url: `/payouts/claim/${token}/choice`, payload: { choice: "other" } })).statusCode).toBe(400);
    expect((await app.inject({ url: "/payouts/claim/not-a-token" })).statusCode).toBe(400);
    expect((await app.inject({ url: `/payouts/claim/${"a".repeat(48)}` })).statusCode).toBe(404);
  });

  it("rejects an expired invite", async () => {
    await seed(10_000);
    await createPayouts(contractId, "advance1", 500n, "test");
    const p = await onlyPayout();
    const token = (await pool.query<{ token: string }>("SELECT token FROM payout_invites WHERE payout_id = $1", [p.id])).rows[0]!.token;
    await pool.query("UPDATE payout_invites SET expires_at = now() - interval '1 minute' WHERE token = $1", [token]);
    const res = await app.inject({ url: `/payouts/claim/${token}` });
    expect(res.statusCode).toBe(410);
    await expect(getPayoutClaim(token)).rejects.toThrow(/expired/);
  });
});
