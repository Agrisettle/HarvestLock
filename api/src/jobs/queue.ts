import type { Pool, PoolClient } from "pg";
import { pool as defaultPool } from "../db/pool.js";

/**
 * A Postgres-backed job queue (issue #588). No extra service and no new
 * dependency: jobs live in the `jobs` table (migration 019), and workers
 * claim them with `FOR UPDATE SKIP LOCKED`, so any number of worker
 * processes can share one queue without taking the same job twice.
 *
 * A claimed job carries a lease. The worker renews it while the handler
 * runs; if the worker dies mid-run (a deploy, a crash, an OOM kill) the
 * lease runs out and the next claim takes the job again. Every claim
 * counts as an attempt, so a job that keeps killing its worker still ends
 * up dead instead of looping forever. Completing or failing a job checks
 * the lease holder, so a worker that lost its lease can't overwrite the
 * outcome of the one that took over.
 */

type Db = Pool | PoolClient;

export interface Job {
  id: string;
  name: string;
  payload: Record<string, unknown>;
  status: "queued" | "running" | "succeeded" | "dead";
  attempts: number;
  max_attempts: number;
  run_at: Date;
  locked_by: string | null;
  lease_expires_at: Date | null;
  last_error: string | null;
  dedupe_key: string | null;
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

export interface EnqueueOptions {
  /** When the job may first run. Defaults to now. */
  runAt?: Date;
  maxAttempts?: number;
  /** At most one job with this key is ever created; a second enqueue returns null. */
  dedupeKey?: string;
}

export async function enqueue(
  name: string,
  payload: Record<string, unknown> = {},
  opts: EnqueueOptions = {},
  db: Db = defaultPool,
): Promise<Job | null> {
  const { rows } = await db.query<Job>(
    `INSERT INTO jobs (name, payload, run_at, max_attempts, dedupe_key)
     VALUES ($1, $2, COALESCE($3, now()), $4, $5)
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING *`,
    [name, JSON.stringify(payload), opts.runAt ?? null, opts.maxAttempts ?? 5, opts.dedupeKey ?? null],
  );
  return rows[0] ?? null;
}

/**
 * Jobs whose worker vanished on their last allowed attempt: they will not
 * be retried, so they go to the dead-letter state with the reason.
 */
export async function reapExpired(db: Db = defaultPool): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE jobs
     SET status = 'dead', locked_by = NULL, lease_expires_at = NULL, updated_at = now(), finished_at = now(),
         last_error = 'worker stopped mid-run on the last attempt (lease expired)'
         || COALESCE(E'\\nprevious error: ' || last_error, '')
     WHERE status = 'running' AND lease_expires_at < now() AND attempts >= max_attempts`,
  );
  return rowCount ?? 0;
}

/**
 * Claims the next due job among `names`: a queued job whose run_at has
 * passed, or a running one whose lease ran out. Oldest first. Null when
 * there is nothing to do.
 */
export async function claim(workerId: string, names: readonly string[], leaseMs: number, db: Db = defaultPool): Promise<Job | null> {
  if (names.length === 0) return null;
  const { rows } = await db.query<Job>(
    `UPDATE jobs SET status = 'running', attempts = attempts + 1, locked_by = $1,
       lease_expires_at = now() + ($2::text || ' milliseconds')::interval, updated_at = now()
     WHERE id = (
       SELECT id FROM jobs
       WHERE name = ANY($3::text[])
         AND ((status = 'queued' AND run_at <= now())
              OR (status = 'running' AND lease_expires_at < now() AND attempts < max_attempts))
       ORDER BY run_at, id
       FOR UPDATE SKIP LOCKED
       LIMIT 1
     )
     RETURNING *`,
    [workerId, String(Math.round(leaseMs)), names],
  );
  return rows[0] ?? null;
}

/** Extends the lease while the handler runs. False when this worker no longer holds it. */
export async function heartbeat(id: string, workerId: string, leaseMs: number, db: Db = defaultPool): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE jobs SET lease_expires_at = now() + ($3::text || ' milliseconds')::interval, updated_at = now()
     WHERE id = $1 AND locked_by = $2 AND status = 'running'`,
    [id, workerId, String(Math.round(leaseMs))],
  );
  return (rowCount ?? 0) > 0;
}

export async function complete(id: string, workerId: string, db: Db = defaultPool): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE jobs SET status = 'succeeded', locked_by = NULL, lease_expires_at = NULL, last_error = NULL,
       updated_at = now(), finished_at = now()
     WHERE id = $1 AND locked_by = $2 AND status = 'running'`,
    [id, workerId],
  );
  return (rowCount ?? 0) > 0;
}

export interface BackoffPolicy {
  baseMs: number;
  maxMs: number;
  /** 0..1: the delay is scaled by a random factor in [1 - jitter, 1 + jitter]. */
  jitter: number;
}

export const DEFAULT_BACKOFF: BackoffPolicy = { baseMs: 30_000, maxMs: 60 * 60_000, jitter: 0.2 };

/** Exponential: base, 2×base, 4×base… after the 1st, 2nd, 3rd failed attempt, capped, with jitter. */
export function backoffMs(attempt: number, policy: BackoffPolicy = DEFAULT_BACKOFF, random: () => number = Math.random): number {
  const raw = Math.min(policy.maxMs, policy.baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(raw * (1 - policy.jitter + 2 * policy.jitter * random()));
}

/**
 * Records a failed attempt: back to queued with a backoff delay, or dead
 * once attempts are used up. Returns the new status, or null when this
 * worker had lost the lease.
 */
export async function fail(
  id: string,
  workerId: string,
  error: string,
  delayMs: number,
  db: Db = defaultPool,
): Promise<"queued" | "dead" | null> {
  const { rows } = await db.query<{ status: "queued" | "dead" }>(
    `UPDATE jobs SET
       status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
       run_at = CASE WHEN attempts >= max_attempts THEN run_at ELSE now() + ($4::text || ' milliseconds')::interval END,
       finished_at = CASE WHEN attempts >= max_attempts THEN now() ELSE NULL END,
       locked_by = NULL, lease_expires_at = NULL, last_error = $3, updated_at = now()
     WHERE id = $1 AND locked_by = $2 AND status = 'running'
     RETURNING status`,
    [id, workerId, error.slice(0, 4000), String(Math.round(delayMs))],
  );
  return rows[0]?.status ?? null;
}

/** The operator's retry: a dead job goes back to the queue with a fresh set of attempts. */
export async function retryDead(id: string, db: Db = defaultPool): Promise<Job | null> {
  const { rows } = await db.query<Job>(
    `UPDATE jobs SET status = 'queued', attempts = 0, run_at = now(), finished_at = NULL, updated_at = now()
     WHERE id = $1 AND status = 'dead'
     RETURNING *`,
    [id],
  );
  return rows[0] ?? null;
}

export async function getJob(id: string, db: Db = defaultPool): Promise<Job | null> {
  const { rows } = await db.query<Job>(`SELECT * FROM jobs WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

export async function listJobs(
  filter: { status?: Job["status"]; name?: string; limit?: number },
  db: Db = defaultPool,
): Promise<Job[]> {
  const { rows } = await db.query<Job>(
    `SELECT * FROM jobs
     WHERE ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR name = $2)
     ORDER BY updated_at DESC, id DESC
     LIMIT $3`,
    [filter.status ?? null, filter.name ?? null, Math.min(Math.max(filter.limit ?? 50, 1), 200)],
  );
  return rows;
}

export async function summarizeJobs(db: Db = defaultPool): Promise<{ name: string; status: Job["status"]; count: number; oldest: Date }[]> {
  const { rows } = await db.query(
    `SELECT name, status, count(*)::int AS count, min(created_at) AS oldest FROM jobs
     WHERE status <> 'succeeded' OR finished_at > now() - interval '1 day'
     GROUP BY name, status ORDER BY name, status`,
  );
  return rows;
}

/** A recurring job: enqueued once per period, whichever worker gets there first. */
export interface Schedule {
  name: string;
  everyMs: number;
  payload?: Record<string, unknown>;
  maxAttempts?: number;
}

/** Enqueues each schedule's job for the current period. Safe to call from every worker, as often as you like. */
export async function enqueueDue(schedules: readonly Schedule[], now: Date = new Date(), db: Db = defaultPool): Promise<number> {
  let created = 0;
  for (const s of schedules) {
    const period = Math.floor(now.getTime() / s.everyMs) * s.everyMs;
    const job = await enqueue(
      s.name,
      s.payload ?? {},
      { runAt: new Date(period), maxAttempts: s.maxAttempts, dedupeKey: `${s.name}:${new Date(period).toISOString()}` },
      db,
    );
    if (job) created++;
  }
  return created;
}

/** Succeeded jobs are history, not work: kept a while for the operator's view, then deleted. Dead jobs are kept. */
export async function pruneSucceeded(olderThanDays: number, db: Db = defaultPool): Promise<number> {
  const { rowCount } = await db.query(
    `DELETE FROM jobs WHERE status = 'succeeded' AND finished_at < now() - ($1::text || ' days')::interval`,
    [String(olderThanDays)],
  );
  return rowCount ?? 0;
}
