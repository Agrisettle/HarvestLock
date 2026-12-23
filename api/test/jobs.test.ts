import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { buildServer } from "../src/server.js";
import { pool } from "../src/db/pool.js";
import {
  backoffMs,
  claim,
  complete,
  enqueue,
  enqueueDue,
  fail,
  getJob,
  pruneSucceeded,
  reapExpired,
  retryDead,
  type Job,
} from "../src/jobs/queue.js";
import { startWorker, type JobHandler } from "../src/jobs/worker.js";
import { schedulesFromEnv } from "../src/jobs/handlers.js";

/**
 * Issue #588. Real Postgres. Each test uses its own job names, so tests
 * don't claim each other's jobs, and leases are kept to fractions of a
 * second so expiry can be observed without a fake clock.
 */

const name = (tag = "t") => `${tag}.${randomBytes(6).toString("hex")}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quiet = () => {};

async function until(check: () => Promise<boolean>, timeoutMs = 5_000) {
  const start = Date.now();
  while (!(await check())) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting");
    await sleep(25);
  }
}

const status = async (id: string) => (await getJob(id))!.status;

describe("job queue (issue #588)", () => {
  describe("queue primitives", () => {
    it("claims due jobs of the asked names, oldest first, and completes them", async () => {
      const a = name();
      const other = name();
      const first = (await enqueue(a, { n: 1 }))!;
      const second = (await enqueue(a, { n: 2 }))!;
      await enqueue(other);
      await enqueue(a, { n: 3 }, { runAt: new Date(Date.now() + 60_000) });

      const c1 = (await claim("w1", [a], 10_000))!;
      expect(c1).toMatchObject({ id: first.id, status: "running", attempts: 1, locked_by: "w1", payload: { n: 1 } });
      const c2 = (await claim("w1", [a], 10_000))!;
      expect(c2.id).toBe(second.id);
      expect(await claim("w1", [a], 10_000)).toBeNull(); // the third isn't due yet

      expect(await complete(c1.id, "w1")).toBe(true);
      expect(await getJob(c1.id)).toMatchObject({ status: "succeeded", locked_by: null, lease_expires_at: null });
      expect((await getJob(c1.id))!.finished_at).toBeInstanceOf(Date);
    });

    it("creates at most one job per dedupe key", async () => {
      const key = name("key");
      expect(await enqueue(name(), {}, { dedupeKey: key })).not.toBeNull();
      expect(await enqueue(name(), {}, { dedupeKey: key })).toBeNull();
    });

    it("retries a failed job after a backoff, then dead-letters it once attempts run out, and lets the operator retry it", async () => {
      const n = name();
      const job = (await enqueue(n, {}, { maxAttempts: 2 }))!;
      let c = (await claim("w", [n], 10_000))!;
      expect(await fail(c.id, "w", "boom 1", 60_000)).toBe("queued");
      let row = (await getJob(job.id))!;
      expect(row).toMatchObject({ status: "queued", attempts: 1, last_error: "boom 1", locked_by: null });
      expect(row.run_at.getTime()).toBeGreaterThan(Date.now() + 50_000);
      expect(await claim("w", [n], 10_000)).toBeNull(); // backing off

      await pool.query(`UPDATE jobs SET run_at = now() WHERE id = $1`, [job.id]);
      c = (await claim("w", [n], 10_000))!;
      expect(c.attempts).toBe(2);
      expect(await fail(c.id, "w", "boom 2", 60_000)).toBe("dead");
      row = (await getJob(job.id))!;
      expect(row).toMatchObject({ status: "dead", attempts: 2, last_error: "boom 2" });
      expect(await claim("w", [n], 10_000)).toBeNull();

      expect(await retryDead(job.id)).toMatchObject({ status: "queued", attempts: 0 });
      expect((await claim("w", [n], 10_000))!.id).toBe(job.id);
      expect(await retryDead(job.id)).toBeNull(); // only dead jobs
    });

    it("backs off exponentially with a cap and jitter", () => {
      const policy = { baseMs: 1_000, maxMs: 10_000, jitter: 0.2 };
      const mid = () => 0.5;
      expect([1, 2, 3, 4, 5, 6].map((a) => backoffMs(a, policy, mid))).toEqual([1_000, 2_000, 4_000, 8_000, 10_000, 10_000]);
      expect(backoffMs(1, policy, () => 0)).toBe(800);
      expect(backoffMs(1, policy, () => 1)).toBe(1_200);
    });
  });

  describe("leases", () => {
    it("hands an abandoned job to another worker once its lease expires, and fences off the old worker", async () => {
      const n = name();
      const job = (await enqueue(n))!;
      expect((await claim("crashed", [n], 150))!.id).toBe(job.id);
      expect(await claim("next", [n], 10_000)).toBeNull(); // lease still held
      await sleep(250);
      const taken = (await claim("next", [n], 10_000))!;
      expect(taken).toMatchObject({ id: job.id, attempts: 2, locked_by: "next" });
      // The first worker comes back late: it can't overwrite the new holder's outcome.
      expect(await complete(job.id, "crashed")).toBe(false);
      expect(await fail(job.id, "crashed", "late", 0)).toBeNull();
      expect(await complete(job.id, "next")).toBe(true);
    });

    it("dead-letters a job whose worker died on its last attempt", async () => {
      const n = name();
      const job = (await enqueue(n, {}, { maxAttempts: 1 }))!;
      await claim("crashed", [n], 50);
      await sleep(120);
      expect(await claim("next", [n], 10_000)).toBeNull();
      expect(await reapExpired()).toBeGreaterThanOrEqual(1);
      expect(await getJob(job.id)).toMatchObject({ status: "dead" });
      expect((await getJob(job.id))!.last_error).toMatch(/lease expired/);
    });
  });

  describe("worker", () => {
    it("survives a restart mid-run: a job interrupted by a deploy is finished by the next worker", async () => {
      const n = name();
      const job = (await enqueue(n, { step: "import" }))!;
      let started!: () => void;
      const running = new Promise<void>((r) => (started = r));
      // Worker 1's handler never finishes (a long import, a hung RPC call) and ignores the stop signal.
      const hang: JobHandler = () => {
        started();
        return new Promise(() => {});
      };
      const w1 = startWorker({ handlers: { [n]: hang }, leaseMs: 300, pollMs: 20, log: quiet, workerId: "w1" });
      await running;
      expect(await getJob(job.id)).toMatchObject({ status: "running", locked_by: "w1", attempts: 1 });

      // The deploy: worker 1 is told to stop and gives up after its grace period.
      await w1.stop(50);
      expect(await status(job.id)).toBe("running"); // not lost, not marked done

      const done: string[] = [];
      const w2 = startWorker({
        handlers: { [n]: async ({ job: j }) => void done.push(j.id) },
        leaseMs: 5_000,
        pollMs: 20,
        log: quiet,
        workerId: "w2",
      });
      await until(async () => (await status(job.id)) === "succeeded");
      await w2.stop();
      expect(done).toEqual([job.id]);
      expect(await getJob(job.id)).toMatchObject({ attempts: 2, locked_by: null });
    });

    it("keeps renewing the lease while a slow handler works, so no second worker starts it", async () => {
      const n = name();
      const job = (await enqueue(n))!;
      let calls = 0;
      const slow: JobHandler = async () => {
        calls++;
        await sleep(600);
      };
      const w1 = startWorker({ handlers: { [n]: slow }, leaseMs: 200, pollMs: 20, log: quiet });
      const w2 = startWorker({ handlers: { [n]: slow }, leaseMs: 200, pollMs: 20, log: quiet });
      await until(async () => (await status(job.id)) === "succeeded");
      await Promise.all([w1.stop(), w2.stop()]);
      expect(calls).toBe(1);
      expect((await getJob(job.id))!.attempts).toBe(1);
    });

    it("retries a throwing handler with backoff and dead-letters it at the limit", async () => {
      const n = name();
      const job = (await enqueue(n, {}, { maxAttempts: 3 }))!;
      let calls = 0;
      const w = startWorker({
        handlers: {
          [n]: async () => {
            calls++;
            throw new Error(`attempt ${calls} failed`);
          },
        },
        backoff: { baseMs: 10, maxMs: 20, jitter: 0 },
        pollMs: 10,
        log: quiet,
      });
      await until(async () => (await status(job.id)) === "dead");
      await w.stop();
      expect(calls).toBe(3);
      expect((await getJob(job.id))!.last_error).toMatch(/attempt 3 failed/);
    });

    it("scales out: two workers share one queue and run each job exactly once", async () => {
      const n = name();
      const ids = new Set<string>();
      for (let i = 0; i < 20; i++) ids.add((await enqueue(n, { i }))!.id);
      const seen: string[] = [];
      const handler: JobHandler = async ({ job }) => {
        seen.push(job.id);
        await sleep(5);
      };
      const workers = [1, 2].map((i) => startWorker({ handlers: { [n]: handler }, concurrency: 3, pollMs: 10, log: quiet, workerId: `w${i}` }));
      await until(async () => {
        const { rows } = await pool.query(`SELECT count(*)::int AS c FROM jobs WHERE name = $1 AND status = 'succeeded'`, [n]);
        return rows[0].c === 20;
      });
      await Promise.all(workers.map((w) => w.stop()));
      expect(seen.length).toBe(20);
      expect(new Set(seen)).toEqual(ids);
    });

    it("enqueues each schedule once per period, however many workers ask", async () => {
      const n = name();
      const schedules = [{ name: n, everyMs: 60_000 }];
      const at = new Date("2026-03-01T10:00:30Z");
      expect(await enqueueDue(schedules, at)).toBe(1);
      expect(await enqueueDue(schedules, new Date("2026-03-01T10:00:59Z"))).toBe(0);
      expect(await enqueueDue(schedules, new Date("2026-03-01T10:01:00Z"))).toBe(1);
      const { rows } = await pool.query<Job>(`SELECT * FROM jobs WHERE name = $1 ORDER BY run_at`, [n]);
      expect(rows.map((r) => r.dedupe_key)).toEqual([`${n}:2026-03-01T10:00:00.000Z`, `${n}:2026-03-01T10:01:00.000Z`]);
    });
  });

  it("prunes old succeeded jobs and keeps dead ones", async () => {
    const n = name();
    const ok = (await enqueue(n))!;
    const dead = (await enqueue(n, {}, { maxAttempts: 1 }))!;
    await claim("w", [n], 10_000).then((j) => complete(j!.id, "w"));
    await claim("w", [n], 10_000).then((j) => fail(j!.id, "w", "x", 0));
    await pool.query(`UPDATE jobs SET finished_at = now() - interval '30 days' WHERE name = $1`, [n]);
    await pruneSucceeded(14);
    expect(await getJob(ok.id)).toBeNull();
    expect(await getJob(dead.id)).toMatchObject({ status: "dead" });
  });

  it("schedules only the work that is configured", () => {
    expect(schedulesFromEnv({}).map((s) => s.name)).toEqual([
      "jobs.prune",
      "vouchers.expire",
      "webhooks.deliver",
      "deadlines.sweep",
      "events.index",
    ]);
    expect(schedulesFromEnv({ SDP_MODE: "sandbox", PAYOUTS_EVERY_MINUTES: "10" })).toEqual([
      { name: "jobs.prune", everyMs: 86_400_000 },
      { name: "vouchers.expire", everyMs: 86_400_000 },
      { name: "webhooks.deliver", everyMs: 60_000 },
      { name: "deadlines.sweep", everyMs: 300_000 },
      { name: "events.index", everyMs: 300_000 },
      { name: "payouts.run", everyMs: 600_000 },
      { name: "payouts.reconcile", everyMs: 86_400_000 },
    ]);
    expect(schedulesFromEnv({ RECEIPT_SECRET: "S", ANCHOR_TESTNET_SECRET: "S" })).toContainEqual({
      name: "maintenance.nightly",
      everyMs: 86_400_000,
      maxAttempts: 3,
    });
    expect(schedulesFromEnv({ RECEIPT_SECRET: "S" }).map((s) => s.name)).not.toContain("maintenance.nightly");
  });

  describe("operator view", () => {
    let app: FastifyInstance;
    const KEY = "k".repeat(40);
    beforeAll(async () => {
      process.env.OPERATOR_API_KEY = KEY;
      app = await buildServer();
    });
    afterAll(async () => {
      await app.close();
    });

    it("lists dead jobs, summarises the queue and retries a dead job; operator only", async () => {
      const n = name();
      const job = (await enqueue(n, { contractId: "C1" }, { maxAttempts: 1 }))!;
      await claim("w", [n], 10_000).then((j) => fail(j!.id, "w", "provider timeout", 0));

      const headers = { "x-operator-key": KEY };
      const list = await app.inject({ method: "GET", url: `/v1/admin/jobs?status=dead&name=${n}`, headers });
      expect(list.statusCode).toBe(200);
      expect(list.json().jobs).toEqual([
        expect.objectContaining({ id: job.id, name: n, status: "dead", attempts: 1, lastError: "provider timeout", payload: { contractId: "C1" } }),
      ]);

      const summary = await app.inject({ method: "GET", url: "/v1/admin/jobs/summary", headers });
      expect(summary.json().jobs).toContainEqual(expect.objectContaining({ name: n, status: "dead", count: 1 }));

      const retried = await app.inject({ method: "POST", url: `/v1/admin/jobs/${job.id}/retry`, headers });
      expect(retried.json()).toMatchObject({ id: job.id, status: "queued", attempts: 0 });
      expect((await app.inject({ method: "POST", url: `/v1/admin/jobs/${job.id}/retry`, headers })).statusCode).toBe(400);
      expect((await app.inject({ method: "POST", url: `/v1/admin/jobs/999999999999/retry`, headers })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: "/v1/admin/jobs?status=weird", headers })).statusCode).toBe(400);

      expect((await app.inject({ method: "GET", url: "/v1/admin/jobs" })).statusCode).toBe(403);
      expect((await app.inject({ method: "GET", url: "/v1/admin/jobs", headers: { "x-operator-key": "wrong".repeat(10) } })).statusCode).toBe(403);
      expect((await app.inject({ method: "POST", url: `/v1/admin/jobs/${job.id}/retry` })).statusCode).toBe(403);
    });
  });
});
