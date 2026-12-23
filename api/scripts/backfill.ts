import "dotenv/config";
import { StrKey } from "@stellar/stellar-sdk";
import { pool } from "../src/db/pool.js";
import { server } from "../src/stellar/rpc.js";
import { getCommitment } from "../src/stellar/client.js";
import { backfillContracts, listAllContractIds } from "../src/events/backfill.js";
import { drainEventHooks, registerEventHooks } from "../src/events/hooks.js";
import { closeEventNotifier } from "../src/events/store.js";

/**
 * Backfill command (issue #543): rebuilds event history for
 * commitments created before the event log existed.
 *
 *   npm run backfill -- --contract C... [--contract C...]
 *   npm run backfill -- --all
 *   npm run backfill -- --all --dry-run
 *   npm run backfill -- --all --resume   (same as a rerun: resume is default)
 *
 * Combines whatever RPC events are still in retention with a
 * synthesised snapshot event marking where real history begins.
 * Idempotent and resumable: inserts dedupe on RPC event id and the
 * snapshot exists at most once per contract, so re-running (after a
 * crash, or deliberately) only writes what is missing. See
 * docs/runbooks/backfill.md.
 */

function parseArgs(argv: string[]): { contracts: string[]; all: boolean; dryRun: boolean } {
  const contracts: string[] = [];
  let all = false;
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--all") {
      all = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--resume") {
      // Resume is derived from the log itself; accepted for runbook clarity.
    } else if (arg === "--contract") {
      const value = argv[++i];
      if (!value) throw new Error("--contract needs a contract id");
      contracts.push(...value.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith("--contract=")) {
      contracts.push(...arg.slice("--contract=".length).split(",").map((s) => s.trim()).filter(Boolean));
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (all && contracts.length > 0) throw new Error("pass either --all or --contract, not both");
  if (!all && contracts.length === 0) throw new Error("pass --all or --contract <id>[,<id>...]");
  for (const id of contracts) {
    if (!StrKey.isValidContract(id)) throw new Error(`not a valid contract ID: ${id}`);
  }
  return { contracts: [...new Set(contracts)], all, dryRun };
}

async function main(): Promise<void> {
  const { contracts, all, dryRun } = parseArgs(process.argv.slice(2));
  registerEventHooks({
    log: (err, msg) => console.warn(JSON.stringify({ level: "warn", msg, err: String(err) })),
  });

  const ids = all ? await listAllContractIds() : contracts;
  if (ids.length === 0) {
    console.log("no commitments in the cache to backfill (--all reads the commitments table)");
    return;
  }
  console.log(
    `backfilling ${ids.length} commitment(s)${dryRun ? " (dry run — no writes)" : ""}; ` +
      `safe to re-run at any time, already-recorded events are skipped`,
  );

  const started = Date.now();
  let done = 0;
  const { reports, failed } = await backfillContracts(
    ids,
    {
      fetchView: getCommitment,
      fetchLatestLedger: async () => (await server.getLatestLedger()).sequence,
    },
    {
      dryRun,
      onProgress: (msg) => console.log(msg),
      onContractDone: () => {
        done++;
        console.log(`progress: ${done}/${ids.length} contract(s) complete`);
      },
    },
  );

  const rpcInserted = reports.reduce((n, r) => n + r.rpcInserted, 0);
  const rpcPresent = reports.reduce((n, r) => n + r.rpcAlreadyPresent, 0);
  const snapshots = reports.filter((r) => r.snapshotInserted).length;
  console.log(
    `done in ${Math.round((Date.now() - started) / 1000)}s: ${reports.length} ok, ${failed.length} failed; ` +
      `rpc events +${rpcInserted} (${rpcPresent} already present), snapshots inserted ${snapshots}`,
  );
  for (const f of failed) console.error(`FAILED ${f.contractId}: ${f.error}`);
  if (failed.length > 0) process.exitCode = 1;
}

main()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 2;
  })
  .finally(async () => {
    await drainEventHooks().catch(() => undefined);
    await closeEventNotifier().catch(() => undefined);
    await pool.end().catch(() => undefined);
  });
