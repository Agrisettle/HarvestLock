import "dotenv/config";
import { pool } from "./db/pool.js";
import { JOB_HANDLERS, schedulesFromEnv } from "./jobs/handlers.js";
import { startWorker } from "./jobs/worker.js";
import { drainEventHooks, registerEventHooks } from "./events/hooks.js";
import { closeEventNotifier } from "./events/store.js";

// Events recorded by this process (events.index, deadlines.sweep
// reads) fan out to webhooks + deadline recomputation like any other
// writer (#541-#544). Guarded, so importing handlers stays inert.
registerEventHooks({
  log: (err, msg) => console.warn(JSON.stringify({ level: "warn", msg, err: String(err) })),
});

/**
 * The background worker process (issue #588), deployed as its own service
 * (render.yaml) so it scales separately from the web process and a deploy
 * of either doesn't lose work: an interrupted job's lease expires and the
 * next worker picks it up. See docs/job-queue.md.
 */
const worker = startWorker({
  handlers: JOB_HANDLERS,
  schedules: schedulesFromEnv(),
  concurrency: Number(process.env.JOB_CONCURRENCY ?? 2),
  leaseMs: Number(process.env.JOB_LEASE_SECONDS ?? 300) * 1000,
});

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(JSON.stringify({ level: "info", msg: "worker stopping", signal }));
  await worker.stop(Number(process.env.JOB_SHUTDOWN_GRACE_SECONDS ?? 25) * 1000);
  await drainEventHooks().catch(() => undefined);
  await closeEventNotifier();
  await pool.end();
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
