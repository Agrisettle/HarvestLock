import { pool } from "../db/pool.js";
import type { Commitment } from "../stellar/client.js";
import {
  fetchContractRpcEvents,
  type GetEventsPageFn,
  type IndexedRpcEvent,
} from "./indexer.js";
import { recordRpcEvent, recordSnapshotEvent } from "./store.js";

/**
 * Backfill (#543): rebuilds a usable event history for commitments
 * created before the event log existed, by combining whatever RPC
 * events are still within retention with a synthesised snapshot of
 * current state. The snapshot event marks where real history begins;
 * everything before it is represented by that one state picture
 * instead of being silently missing.
 *
 * Idempotent and resumable by construction: RPC inserts dedupe on
 * the RPC event id, the snapshot inserts at most once per contract,
 * and progress is derived from the log itself (what is already there
 * is skipped). Re-running after a crash therefore continues where
 * the previous run stopped — there is no separate checkpoint file to
 * lose. `--dry-run` performs the reads and reports the plan without
 * writing anything.
 */

export interface BackfillContractDeps {
  fetchRpcEvents?: (contractId: string) => Promise<{ events: IndexedRpcEvent[]; truncated: boolean }>;
  getPage?: GetEventsPageFn;
  fetchView?: (contractId: string) => Promise<Commitment>;
  /** Latest ledger the indexer has seen; stamped on the snapshot. */
  fetchLatestLedger?: () => Promise<number | null>;
}

export interface BackfillContractOptions {
  dryRun?: boolean;
  onProgress?: (message: string) => void;
}

export interface BackfillReport {
  contractId: string;
  dryRun: boolean;
  rpcFetched: number;
  rpcInserted: number;
  rpcAlreadyPresent: number;
  snapshotInserted: boolean;
  snapshotAlreadyPresent: boolean;
  rpcTruncated: boolean;
  status: string;
}

export async function backfillContract(
  contractId: string,
  deps: BackfillContractDeps = {},
  opts: BackfillContractOptions = {},
): Promise<BackfillReport> {
  const dryRun = opts.dryRun ?? false;
  const progress = opts.onProgress ?? (() => undefined);
  const fetchRpc =
    deps.fetchRpcEvents ??
    (async (id: string) => {
      const r = await fetchContractRpcEvents(id, deps.getPage ? { getPage: deps.getPage } : {});
      return { events: r.events, truncated: r.truncated };
    });
  const fetchView =
    deps.fetchView ??
    (async (id: string) => {
      const { getCommitment } = await import("../stellar/client.js");
      return getCommitment(id);
    });

  progress(`${contractId}: fetching RPC events${dryRun ? " (dry run)" : ""}`);
  const { events, truncated } = await fetchRpc(contractId);
  progress(`${contractId}: ${events.length} RPC event(s) available${truncated ? " (page cap hit; history may be longer)" : ""}`);

  const view = await fetchView(contractId);
  progress(`${contractId}: live status ${view.status}`);

  let rpcInserted = 0;
  let rpcAlreadyPresent = 0;
  if (dryRun) {
    // Count what would be new without writing: an event is new when
    // its RPC id is not already in the log.
    const existing = new Set(
      (
        await pool.query<{ rpc_event_id: string }>(
          `SELECT rpc_event_id FROM commitment_events WHERE contract_id = $1 AND rpc_event_id IS NOT NULL`,
          [contractId],
        )
      ).rows.map((r) => r.rpc_event_id),
    );
    for (const e of events) {
      if (existing.has(e.rpcEventId)) rpcAlreadyPresent++;
      else rpcInserted++;
    }
  } else {
    for (const e of events) {
      const row = await recordRpcEvent({
        contractId,
        rpcEventId: e.rpcEventId,
        eventType: e.eventType,
        ledgerSequence: e.ledgerSequence,
        txHash: e.txHash,
        occurredAt: e.occurredAt,
        payload: e.payload,
        buyerAddress: view.buyer,
        cooperativeAddress: view.cooperative,
        warehouseAddress: view.warehouse_operator,
      });
      if (row) rpcInserted++;
      else rpcAlreadyPresent++;
    }
  }

  let snapshotInserted = false;
  let snapshotAlreadyPresent = false;
  if (dryRun) {
    const { rows } = await pool.query(
      `SELECT 1 FROM commitment_events WHERE contract_id = $1 AND event_type = 'snapshot' LIMIT 1`,
      [contractId],
    );
    snapshotAlreadyPresent = rows.length > 0;
    snapshotInserted = !snapshotAlreadyPresent;
  } else {
    const ledger = deps.fetchLatestLedger ? await deps.fetchLatestLedger().catch(() => null) : null;
    const snapshot = await recordSnapshotEvent({ contractId, commitment: view, ledgerSequence: ledger });
    snapshotInserted = snapshot !== null;
    snapshotAlreadyPresent = snapshot === null;
  }

  const report: BackfillReport = {
    contractId,
    dryRun,
    rpcFetched: events.length,
    rpcInserted,
    rpcAlreadyPresent,
    snapshotInserted,
    snapshotAlreadyPresent,
    rpcTruncated: truncated,
    status: view.status,
  };
  progress(
    `${contractId}: done — rpc +${report.rpcInserted} (${report.rpcAlreadyPresent} already present), ` +
      `snapshot ${snapshotInserted ? "inserted" : "already present"}`,
  );
  return report;
}

export interface BackfillAllOptions extends BackfillContractOptions {
  onContractDone?: (report: BackfillReport) => void;
}

/** Backfills each contract in order; a failure on one is recorded and the rest still run. */
export async function backfillContracts(
  contractIds: readonly string[],
  deps: BackfillContractDeps = {},
  opts: BackfillAllOptions = {},
): Promise<{ reports: BackfillReport[]; failed: { contractId: string; error: string }[] }> {
  const reports: BackfillReport[] = [];
  const failed: { contractId: string; error: string }[] = [];
  for (const contractId of contractIds) {
    try {
      const report = await backfillContract(contractId, deps, opts);
      reports.push(report);
      opts.onContractDone?.(report);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      failed.push({ contractId, error: message });
      opts.onProgress?.(`${contractId}: FAILED — ${message}`);
    }
  }
  return { reports, failed };
}

/** Every contract the cache knows about (--all). */
export async function listAllContractIds(): Promise<string[]> {
  const { rows } = await pool.query<{ contract_id: string }>(
    `SELECT contract_id FROM commitments ORDER BY created_at, contract_id`,
  );
  return rows.map((r) => r.contract_id);
}

// Re-exported type used by the CLI's arg plumbing.
export type { GetEventsPageFn };
