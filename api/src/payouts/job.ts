import "dotenv/config";
import { pool } from "../db/pool.js";
import { payoutsReconcile, payoutsRun } from "../jobs/handlers.js";

// One-off runs by hand. The worker (src/worker.ts) runs the same code on a
// schedule through the job queue: `payouts.run` every few minutes,
// `payouts.reconcile` once a day.
const command = process.argv[2];
try {
  if (command === "run") await payoutsRun();
  else if (command === "reconcile") {
    const { mismatched } = await payoutsReconcile();
    if (mismatched.length) process.exitCode = 1;
  } else throw new Error("usage: payouts <run|reconcile>");
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
