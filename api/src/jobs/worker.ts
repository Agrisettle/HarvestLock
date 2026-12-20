import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  DEFAULT_BACKOFF,
  backoffMs,
  claim,
  complete,
  enqueueDue,
  fail,
  heartbeat,
  reapExpired,
  type BackoffPolicy,
  type Job,
  type Schedule,
} from "./queue.js";

export interface JobContext {
  job: Job;
  /** Aborted when the worker is asked to stop; long handlers should check it between steps. */
  signal: AbortSignal;
}

export type JobHandler = (ctx: JobContext) => Promise<void>;

export interface WorkerOptions {
  handlers: Record<string, JobHandler>;
  schedules?: readonly Schedule[];
  /** Jobs this worker runs at once. Scale out by running more workers, not just by raising this. */
  concurrency?: number;
  /** How long to sleep when there is nothing to claim. */
  pollMs?: number;
  /** A claimed job's lease; renewed every leaseMs / 3 while the handler runs. */
  leaseMs?: number;
  backoff?: BackoffPolicy;
  /** How often to enqueue due schedules and reap dead leases. */
  maintenanceMs?: number;
  workerId?: string;
  log?: (level: "info" | "warn" | "error", message: string, fields?: Record<string, unknown>) => void;
}

export interface RunningWorker {
  readonly workerId: string;
  /**
   * Stops claiming, aborts in-flight handlers' signals, and waits up to
   * `graceMs` for them. A job still running after that keeps its lease
   * until it expires, and is then claimed again by another worker: it is
   * never lost.
   */
  stop(graceMs?: number): Promise<void>;
  /** Resolves when the loop has nothing in flight and nothing due (tests). */
  idle(): Promise<void>;
}

const defaultLog: NonNullable<WorkerOptions["log"]> = (level, message, fields) => {
  const line = JSON.stringify({ level, msg: message, ...fields });
  if (level === "error") console.error(line);
  else console.log(line);
};

export function startWorker(opts: WorkerOptions): RunningWorker {
  const names = Object.keys(opts.handlers);
  const concurrency = Math.max(1, opts.concurrency ?? 2);
  const pollMs = opts.pollMs ?? 1_000;
  const leaseMs = opts.leaseMs ?? 5 * 60_000;
  const backoff = opts.backoff ?? DEFAULT_BACKOFF;
  const maintenanceMs = opts.maintenanceMs ?? 30_000;
  const workerId = opts.workerId ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
  const log = opts.log ?? defaultLog;
  const abort = new AbortController();
  const inFlight = new Set<Promise<void>>();
  // Lease heartbeats, so stop() can end them for handlers that outlive the
  // grace period: their leases must be allowed to expire.
  const heartbeats = new Set<ReturnType<typeof setInterval>>();
  let stopping = false;
  let lastMaintenance = 0;
  let idleWaiters: (() => void)[] = [];
  let wake: (() => void) | null = null;

  async function run(job: Job) {
    const timer = setInterval(() => {
      heartbeat(job.id, workerId, leaseMs).then(
        (held) => {
          if (!held) log("warn", "lost the lease on a running job", { jobId: job.id, name: job.name });
        },
        (err: unknown) => log("warn", "heartbeat failed", { jobId: job.id, error: String(err) }),
      );
    }, Math.max(50, Math.floor(leaseMs / 3)));
    heartbeats.add(timer);
    try {
      await opts.handlers[job.name]!({ job, signal: abort.signal });
      if (!(await complete(job.id, workerId))) log("warn", "finished a job whose lease another worker had taken", { jobId: job.id });
      else log("info", "job succeeded", { jobId: job.id, name: job.name, attempt: job.attempts });
    } catch (err) {
      const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
      const status = await fail(job.id, workerId, message, backoffMs(job.attempts, backoff)).catch((e: unknown) => {
        log("error", "could not record a job failure", { jobId: job.id, error: String(e) });
        return null;
      });
      log(status === "dead" ? "error" : "warn", status === "dead" ? "job dead: out of attempts" : "job failed, will retry", {
        jobId: job.id,
        name: job.name,
        attempt: job.attempts,
        maxAttempts: job.max_attempts,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      clearInterval(timer);
      heartbeats.delete(timer);
    }
  }

  async function maintenance() {
    if (Date.now() - lastMaintenance < maintenanceMs) return;
    lastMaintenance = Date.now();
    const reaped = await reapExpired();
    if (reaped) log("error", "jobs dead after their worker stopped on the last attempt", { count: reaped });
    if (opts.schedules?.length) await enqueueDue(opts.schedules);
  }

  const loop = (async () => {
    while (!stopping) {
      try {
        await maintenance();
        if (inFlight.size < concurrency) {
          const job = await claim(workerId, names, leaseMs);
          if (job) {
            const p: Promise<void> = run(job).finally(() => {
              inFlight.delete(p);
              wake?.();
            });
            inFlight.add(p);
            continue;
          }
        }
      } catch (err) {
        log("error", "worker loop error", { error: String(err) });
      }
      if (inFlight.size === 0) {
        for (const resolve of idleWaiters) resolve();
        idleWaiters = [];
      }
      // Sleep until the poll interval passes or a slot frees up.
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, pollMs);
        wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      wake = null;
    }
  })();

  log("info", "worker started", { workerId, jobs: names, concurrency });

  return {
    workerId,
    async stop(graceMs = 30_000) {
      stopping = true;
      wake?.();
      abort.abort();
      await loop;
      const all = Promise.all(inFlight);
      await Promise.race([all, new Promise((r) => setTimeout(r, graceMs))]);
      if (inFlight.size) {
        for (const t of heartbeats) clearInterval(t);
        heartbeats.clear();
        log("warn", "stopped with jobs still running; their leases will expire and another worker will retry them", { count: inFlight.size });
      }
      for (const resolve of idleWaiters) resolve();
    },
    idle() {
      return new Promise<void>((resolve) => idleWaiters.push(resolve));
    },
  };
}
