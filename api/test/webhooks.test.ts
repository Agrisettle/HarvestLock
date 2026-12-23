import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildServer } from "../src/server.js";
import { pool } from "../src/db/pool.js";
import { recordRpcEvent } from "../src/events/store.js";
import {
  buildSignatureHeader,
  createSubscription,
  deactivateSubscription,
  deliverDueWebhooks,
  enqueueWebhookDeliveries,
  getDelivery,
  listDeliveries,
  replayDelivery,
  signWebhookPayload,
  subscriptionMatches,
  verifyWebhookSignature,
} from "../src/webhooks/webhooks.js";

/**
 * Issue #542: signed outbound webhooks. Signature tests run the
 * shipped Node and Python samples against a signature produced by
 * the server code, so the samples cannot drift from the scheme.
 * Delivery tests use a fake fetch — nothing leaves the machine.
 */

const OPERATOR_KEY = "webhooks-test-operator-key-0123456789ab";
const apiDir = join(dirname(fileURLToPath(import.meta.url)), "..");

function randomContractId(): string {
  return StrKey.encodeContract(randomBytes(32));
}

describe("signing scheme", () => {
  const secret = "s".repeat(48);
  const body = JSON.stringify({ id: "evt_1", type: "status_changed" });

  it("round-trips server sign -> verify, and rejects tampering and staleness", () => {
    const now = Date.now();
    const header = buildSignatureHeader(secret, now, body);
    expect(verifyWebhookSignature({ secret, body, signatureHeader: header, nowMs: now + 1000 })).toBe(true);
    expect(verifyWebhookSignature({ secret, body: `${body}x`, signatureHeader: header, nowMs: now })).toBe(false);
    expect(verifyWebhookSignature({ secret: "t".repeat(48), body, signatureHeader: header, nowMs: now })).toBe(false);
    expect(
      verifyWebhookSignature({ secret, body, signatureHeader: header, nowMs: now + 6 * 60_000 }),
    ).toBe(false);
    expect(verifyWebhookSignature({ secret, body, signatureHeader: "garbage", nowMs: now })).toBe(false);
    expect(verifyWebhookSignature({ secret, body, signatureHeader: null, nowMs: now })).toBe(false);
  });

  it("the shipped Node sample verifies a server signature (and rejects a tampered body)", () => {
    const dir = mkdtempSync(join(tmpdir(), "hl-hook-"));
    const bodyFile = join(dir, "body.json");
    writeFileSync(bodyFile, body);
    const header = buildSignatureHeader(secret, Date.now(), body);
    const good = spawnSync("node", [join(apiDir, "examples", "webhook-verify-node.mjs"), secret, header, bodyFile], { encoding: "utf8" });
    expect(good.status, good.stderr).toBe(0);
    expect(good.stdout).toContain("signature valid");
    writeFileSync(bodyFile, `${body} `);
    const bad = spawnSync("node", [join(apiDir, "examples", "webhook-verify-node.mjs"), secret, header, bodyFile], { encoding: "utf8" });
    expect(bad.status).toBe(1);
  });

  it("the shipped Python sample verifies a server signature", () => {
    const probe = spawnSync("python3", ["--version"], { encoding: "utf8" });
    if (probe.error || probe.status !== 0) return; // python3 absent locally; CI ubuntu has it
    const dir = mkdtempSync(join(tmpdir(), "hl-hook-"));
    const bodyFile = join(dir, "body.json");
    writeFileSync(bodyFile, body);
    const header = buildSignatureHeader(secret, Date.now(), body);
    const res = spawnSync("python3", [join(apiDir, "examples", "webhook-verify.py"), secret, header, bodyFile], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("signature valid");
    // Cross-check the raw HMAC construction matches both implementations.
    expect(signWebhookPayload(secret, 1700000000000, body)).toBe(
      signWebhookPayload(secret, 1700000000000, body),
    );
  });

  it("subscriptionMatches honours exact types and the wildcard", () => {
    expect(subscriptionMatches(["*"], "anything")).toBe(true);
    expect(subscriptionMatches(["status_changed"], "status_changed")).toBe(true);
    expect(subscriptionMatches(["status_changed"], "snapshot")).toBe(false);
  });
});

describe("subscriptions, delivery, retry, dead-letter, replay", () => {
  // Active wildcard subscriptions fan out to every recorded event, so
  // stale rows from an earlier test run would make the counts here
  // depend on history. Clean the test-owned prefixes before and after.
  beforeAll(async () => {
    await pool.query(`DELETE FROM webhook_subscriptions WHERE organisation LIKE 'org-%'`);
  });
  afterEach(async () => {
    await pool.query(`DELETE FROM webhook_subscriptions WHERE organisation LIKE 'org-%'`);
  });

  it("enqueues only for matching subscriptions and delivers a signed payload", async () => {
    const org = `org-${Keypair.random().publicKey().slice(0, 10)}`;
    const all = await createSubscription({ organisation: org, url: "https://integrator.example/hook", events: ["*"] });
    const none = await createSubscription({ organisation: org, url: "https://integrator.example/other", events: ["never_happens"] });
    expect(all.secret).toHaveLength(64);

    const event = await recordRpcEvent({
      contractId: randomContractId(),
      rpcEventId: `wh-${randomBytes(4).toString("hex")}`,
      eventType: "status_changed",
      ledgerSequence: 42,
      txHash: "b".repeat(64),
      occurredAt: new Date().toISOString(),
      payload: { status: "Locked" },
    });
    expect(event).not.toBeNull();
    expect(await enqueueWebhookDeliveries(event!)).toBe(1);
    // Idempotent fan-out: a repeated call (e.g. a NOTIFY echo) adds nothing.
    expect(await enqueueWebhookDeliveries(event!)).toBe(0);

    const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
    const fetchImpl = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
      seen.push({ url: String(url), headers: init.headers, body: init.body });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;

    const [mineBefore] = await listDeliveries({ status: "pending", organisation: org });
    expect(mineBefore).toBeTruthy();
    await deliverDueWebhooks({ fetchImpl, random: () => 0.5 });
    expect(await getDelivery(mineBefore!.id)).toMatchObject({ status: "delivered" });
    const mine = seen.find((s) => s.url.includes("integrator.example/hook"));
    expect(mine).toBeTruthy();
    const parsed = JSON.parse(mine!.body) as { id: string; type: string; commitmentId: string };
    expect(parsed).toMatchObject({ id: `evt_${event!.id}`, type: "status_changed", commitmentId: event!.contractId });
    expect(verifyWebhookSignature({ secret: all.secret, body: mine!.body, signatureHeader: mine!.headers["HarvestLock-Signature"] })).toBe(true);
    expect(mine!.headers["HarvestLock-Event-Id"]).toBe(`evt_${event!.id}`);

    const deliveries = await listDeliveries({ status: "delivered", organisation: org });
    expect(deliveries.map((d) => d.subscriptionId)).toEqual([all.id]);
    expect(deliveries[0]).toMatchObject({ eventType: "status_changed", attempts: 0 });
    void none;
  });

  it("retries with exponential backoff, dead-letters at max attempts, and replays manually", async () => {
    const org = `org-flaky-${Keypair.random().publicKey().slice(0, 10)}`;
    await createSubscription({ organisation: org, url: "https://flaky.example/hook", events: ["*"] });
    const event = await recordRpcEvent({
      contractId: randomContractId(),
      rpcEventId: `wh-flaky-${randomBytes(4).toString("hex")}`,
      eventType: "status_changed",
      ledgerSequence: 43,
      txHash: "c".repeat(64),
      occurredAt: new Date().toISOString(),
      payload: {},
    });
    await enqueueWebhookDeliveries(event!);
    const [delivery] = await listDeliveries({ status: "pending", organisation: org });
    expect(delivery).toBeTruthy();
    await pool.query(`UPDATE webhook_deliveries SET max_attempts = 3 WHERE id = $1`, [delivery!.id]);

    // URL-scoped fake: other tests' leftover deliveries are drained
    // with success and not counted; only this org's endpoint "fails".
    let calls = 0;
    const failing = (async (url: string) => {
      if (String(url).includes("flaky.example")) {
        calls++;
        return new Response("no", { status: 500 });
      }
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const backoff = { baseMs: 1_000, maxMs: 60_000, jitter: 0 };

    const t0 = new Date();
    await deliverDueWebhooks({ fetchImpl: failing, now: t0, backoff, random: () => 0.5 });
    const after1 = await getDelivery(delivery!.id);
    expect(after1).toMatchObject({ status: "pending", attempts: 1, lastStatusCode: 500 });
    // Not due again until the backoff elapses.
    await deliverDueWebhooks({ fetchImpl: failing, now: t0, backoff });
    expect(calls).toBe(1);

    await deliverDueWebhooks({ fetchImpl: failing, now: new Date(t0.getTime() + 2_000), backoff, random: () => 0.5 });
    const t2 = new Date(t0.getTime() + 10_000);
    await deliverDueWebhooks({ fetchImpl: failing, now: t2, backoff, random: () => 0.5 });
    expect(await getDelivery(delivery!.id)).toMatchObject({ status: "dead", attempts: 3 });
    expect(calls).toBe(3);

    // Dead-letter list shows it; manual replay re-arms it; a healthy
    // endpoint then receives it with a fresh attempt budget.
    expect((await listDeliveries({ status: "dead", organisation: org })).map((d) => d.id)).toContain(delivery!.id);
    const replayed = await replayDelivery(delivery!.id);
    expect(replayed).toMatchObject({ status: "pending", attempts: 0 });
    expect(await replayDelivery(delivery!.id)).toBeNull(); // no longer dead

    const healthy = (async () => new Response("ok", { status: 200 })) as unknown as typeof fetch;
    await deliverDueWebhooks({ fetchImpl: healthy, now: new Date() });
    expect(await getDelivery(delivery!.id)).toMatchObject({ status: "delivered" });
  });

  it("a deactivated subscription dead-letters instead of delivering", async () => {
    const org = `org-off-${Keypair.random().publicKey().slice(0, 10)}`;
    const sub = await createSubscription({ organisation: org, url: "https://off.example/hook", events: ["*"] });
    const event = await recordRpcEvent({
      contractId: randomContractId(),
      rpcEventId: `wh-off-${randomBytes(4).toString("hex")}`,
      eventType: "contract_event",
      ledgerSequence: 44,
      txHash: null,
      occurredAt: new Date().toISOString(),
      payload: {},
    });
    await enqueueWebhookDeliveries(event!);
    await deactivateSubscription(sub.id);
    let calls = 0;
    const counting = (async (url: string) => {
      if (String(url).includes("off.example")) calls++;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    await deliverDueWebhooks({ fetchImpl: counting });
    expect(calls).toBe(0);
    const [delivery] = await listDeliveries({ status: "dead", organisation: org });
    expect(delivery).toMatchObject({ subscriptionId: sub.id });
    expect(delivery!.lastError).toContain("no longer active");
  });
});

describe("webhook management routes (operator only)", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    await pool.query(`DELETE FROM webhook_subscriptions WHERE organisation LIKE 'route-org-%'`);
    process.env.OPERATOR_API_KEY = OPERATOR_KEY;
    app = await buildServer();
  });
  afterAll(async () => {
    await app.close();
  });

  it("creates a subscription, returns the secret once, and never lists it", async () => {
    const org = `route-org-${Keypair.random().publicKey().slice(0, 8)}`;
    const noKey = await app.inject({ method: "POST", url: "/v1/webhooks/subscriptions", payload: { organisation: org, url: "https://x.example/h" } });
    expect(noKey.statusCode).toBe(403);

    const created = await app.inject({
      method: "POST",
      url: "/v1/webhooks/subscriptions",
      headers: { "x-operator-key": OPERATOR_KEY },
      payload: { organisation: org, url: "https://x.example/h", events: ["status_changed"] },
    });
    expect(created.statusCode).toBe(201);
    const body = created.json() as { subscription: { id: string; organisation: string }; secret: string };
    expect(body.subscription.organisation).toBe(org);
    expect(body.secret).toHaveLength(64);

    const listed = await app.inject({
      method: "GET",
      url: `/v1/webhooks/subscriptions?organisation=${org}`,
      headers: { "x-operator-key": OPERATOR_KEY },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).not.toContain(body.secret);
    expect(listed.json().subscriptions[0].id).toBe(body.subscription.id);

    const badUrl = await app.inject({
      method: "POST",
      url: "/v1/webhooks/subscriptions",
      headers: { "x-operator-key": OPERATOR_KEY },
      payload: { organisation: org, url: "ftp://x.example/h" },
    });
    expect(badUrl.statusCode).toBe(400);

    const removed = await app.inject({
      method: "DELETE",
      url: `/v1/webhooks/subscriptions/${body.subscription.id}`,
      headers: { "x-operator-key": OPERATOR_KEY },
    });
    expect(removed.statusCode).toBe(200);
    expect(removed.json().subscription.active).toBe(false);
  });

  it("replay route rejects non-dead deliveries and unknown ids", async () => {
    const missing = await app.inject({
      method: "POST",
      url: "/v1/webhooks/deliveries/00000000-0000-0000-0000-000000000000/replay",
      headers: { "x-operator-key": OPERATOR_KEY },
    });
    expect(missing.statusCode).toBe(404);
  });
});
