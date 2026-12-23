import { Keypair } from "@stellar/stellar-sdk";
import { pool } from "../db/pool.js";
import { smsProviderFromEnv } from "../sms/provider.js";
import { runPayouts } from "../payouts/payouts.js";
import { reconcileCommitment } from "../payouts/reconcile.js";
import { adapterFor, sdpModeFromEnv } from "../payouts/sdp.js";
import { anchor, erase } from "../maintenance.js";
import { runVoucherLifecycle } from "../db/vouchers.js";
import { deliverDueWebhooks } from "../webhooks/webhooks.js";
import { sweepDeadlines } from "../deadlines.js";
import { emailProviderFromEnv } from "../email/provider.js";
import { indexAllCachedContracts } from "../events/indexer.js";
import { getCommitment } from "../stellar/client.js";
import { pruneSucceeded, type Schedule } from "./queue.js";
import type { JobHandler } from "./worker.js";

/**
 * The background work the worker runs (issue #588). Each function is also
 * what the matching one-off script calls (`npm run payouts`,
 * `src/nightly.ts`), so running by hand and running from the queue do
 * the same thing.
 */

type Log = (message: string) => void;

export async function payoutsRun(log: Log = console.log): Promise<void> {
  const adapter = adapterFor(sdpModeFromEnv());
  if (!adapter) return log("SDP_MODE=off, nothing to do");
  await runPayouts({ adapter, sms: smsProviderFromEnv() });
}

/**
 * Reconciles every commitment with members. Mismatches are logged as
 * alerts and returned: they need a person, so retrying won't fix them. A
 * commitment whose reconciliation didn't run at all makes the call throw,
 * so the queue retries it with backoff.
 */
export async function payoutsReconcile(log: Log = console.error): Promise<{ mismatched: string[] }> {
  const adapter = adapterFor(sdpModeFromEnv());
  if (!adapter) {
    log("SDP_MODE=off, nothing to do");
    return { mismatched: [] };
  }
  const { rows } = await pool.query<{ contract_id: string }>("SELECT DISTINCT contract_id FROM allocation_members");
  const mismatched: string[] = [];
  const failed: string[] = [];
  for (const { contract_id } of rows) {
    try {
      const report = await reconcileCommitment(contract_id, adapter);
      if (report.mismatches.length === 0) continue;
      log(`ALERT reconciliation ${contract_id}: ${JSON.stringify(report.mismatches)}`);
      mismatched.push(contract_id);
    } catch (err) {
      log(`ALERT reconciliation ${contract_id} did not run: ${(err as Error).message}`);
      failed.push(contract_id);
    }
  }
  if (failed.length) throw new Error(`reconciliation did not run for ${failed.length} commitment(s): ${failed.join(", ")}`);
  return { mismatched };
}

/** Member-contact erasure, then the daily audit anchor (docs/runbooks/member-access.md). */
export async function nightlyMaintenance(log: Log = console.log): Promise<void> {
  const count = await erase(Keypair.fromSecret(process.env.RECEIPT_SECRET ?? ""));
  log(`Erased member records ${count}`);
  await anchor(Keypair.fromSecret(process.env.ANCHOR_TESTNET_SECRET ?? ""));
}

export async function voucherLifecycleRun(log: Log = console.log): Promise<void> {
  const result = await runVoucherLifecycle({ provider: smsProviderFromEnv(), log });
  log(
    `Voucher lifecycle: ${result.reminders.reminded} reminded, ` +
      `${result.expiry.expiredCount} expired (${result.expiry.expiredValue} credited back)`,
  );
}

/** Drains due signed-webhook deliveries (#542): retries with backoff, dead-letters exhausted rows. */
export async function webhooksDeliver(log: Log = console.log): Promise<void> {
  const r = await deliverDueWebhooks({});
  log(`webhooks.deliver: delivered=${r.delivered} retrying=${r.retrying} dead=${r.dead}`);
}

/**
 * Deadline reminders (#544): recompute every active commitment's
 * schedule from a live read, then send everything due (SMS + email).
 * The email/SMS gateways resolve from env here — the worker is the
 * process that sends — with the same fail-loudly boot rule as SMS.
 */
export async function deadlinesSweep(log: Log = console.log): Promise<void> {
  const r = await sweepDeadlines({
    fetchCommitment: getCommitment,
    sms: smsProviderFromEnv(),
    email: emailProviderFromEnv(),
    log,
  });
  log(
    `deadlines.sweep: contracts=${r.contracts} unreadable=${r.unreadable} created=${r.created} ` +
      `superseded=${r.superseded} sent=${r.dispatch.sent} retrying=${r.dispatch.retrying} failed=${r.dispatch.failed} skipped=${r.dispatch.skipped}`,
  );
}

/** Pulls RPC events for every cached commitment into the event log (#541/#543). */
export async function eventsIndex(log: Log = console.log): Promise<void> {
  const results = await indexAllCachedContracts({
    onProgress: (r) => log(`events.index ${r.contractId}: fetched=${r.fetched} inserted=${r.inserted}${r.truncated ? " (truncated)" : ""}`),
  });
  log(`events.index: ${results.length} commitment(s)`);
}

export const JOB_HANDLERS: Record<string, JobHandler> = {
  "vouchers.expire": () => voucherLifecycleRun(),
  "payouts.run": () => payoutsRun(),
  "payouts.reconcile": async () => {
    await payoutsReconcile();
  },
  "maintenance.nightly": () => nightlyMaintenance(),
  "jobs.prune": async () => {
    await pruneSucceeded(14);
  },
  "webhooks.deliver": () => webhooksDeliver(),
  "deadlines.sweep": () => deadlinesSweep(),
  "events.index": () => eventsIndex(),
};

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/**
 * What runs on a timer. Payouts only when SDP is on, nightly maintenance
 * only when both of its keys are set: an unconfigured job would just fail
 * every day and fill the dead-letter list.
 */
export function schedulesFromEnv(env: NodeJS.ProcessEnv = process.env): Schedule[] {
  const schedules: Schedule[] = [
    { name: "jobs.prune", everyMs: DAY },
    // #529: nightly voucher reminder + expiry/credit-back run.
    { name: "vouchers.expire", everyMs: DAY },
    // #542/#544/#541 surfaces: webhook retries are time-sensitive
    // (backoff floors at 30s), deadline dispatch should land close
    // to its send_at, and the indexer pull keeps SSE histories
    // complete for RPC-only transitions nobody observed via the API.
    { name: "webhooks.deliver", everyMs: MINUTE },
    { name: "deadlines.sweep", everyMs: 5 * MINUTE },
    { name: "events.index", everyMs: 5 * MINUTE },
  ];
  if ((env.SDP_MODE || "off") !== "off") {
    schedules.push({ name: "payouts.run", everyMs: Number(env.PAYOUTS_EVERY_MINUTES ?? 5) * MINUTE });
    schedules.push({ name: "payouts.reconcile", everyMs: DAY });
  }
  // Few attempts: a retried anchor re-sets the same manage_data entry, which
  // is harmless, but repeated failures need a person to check Horizon
  // (docs/runbooks/member-access.md, step 6).
  if (env.RECEIPT_SECRET && env.ANCHOR_TESTNET_SECRET) schedules.push({ name: "maintenance.nightly", everyMs: DAY, maxAttempts: 3 });
  return schedules;
}
