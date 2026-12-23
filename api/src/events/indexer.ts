import { scValToNative, xdr } from "@stellar/stellar-sdk";

type xdrScVal = xdr.ScVal;
import { server } from "../stellar/rpc.js";
import { pool } from "../db/pool.js";
import { recordRpcEvent, type CommitmentEvent } from "./store.js";

/**
 * Pulls a contract's on-chain events from RPC `getEvents` into the
 * event log (#541/#543). This is the indexer the realtime spike
 * assumed: a pull-based cursor walk, idempotent by RPC event id, so
 * it can be re-run (resume) or driven on a schedule (the `events.index`
 * job) without duplicating history.
 *
 * RPC retention is finite: events older than the provider's retention
 * window are simply not returned. The backfill covers that gap with a
 * snapshot event (#543) rather than pretending the history is whole.
 */

export interface IndexedRpcEvent {
  rpcEventId: string;
  eventType: string;
  ledgerSequence: number;
  txHash: string | null;
  occurredAt: string;
  payload: Record<string, unknown>;
}

type RawEvent = {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash?: string;
  topic?: unknown[];
  value?: unknown;
};

export interface GetEventsPage {
  events: RawEvent[];
  cursor: string;
}

/** One page of `getEvents`; injectable so tests never touch the network. */
export type GetEventsPageFn = (req: {
  contractId: string;
  cursor?: string;
  startLedger?: number;
  limit: number;
}) => Promise<GetEventsPage>;

const defaultGetEventsPage: GetEventsPageFn = async ({ contractId, cursor, startLedger, limit }) => {
  const base = { filters: [{ type: "contract" as const, contractIds: [contractId] }], limit };
  const page = cursor
    ? await server.getEvents({ ...base, cursor })
    : await server.getEvents({ ...base, startLedger: startLedger ?? 1 });
  return page as unknown as GetEventsPage;
};

/** JSON-safe rendering of a decoded ScVal (bigint/bytes would otherwise throw or vanish). */
export function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return { bytes_hex: Buffer.from(value).toString("hex") };
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, jsonSafe(v)]));
  }
  return value;
}

function decodeScVal(v: unknown): unknown {
  try {
    return jsonSafe(scValToNative(v as xdrScVal));
  } catch {
    try {
      return { value_xdr: (v as xdrScVal).toXDR("base64") };
    } catch {
      return { value: String(v) };
    }
  }
}

/** Maps one raw RPC event onto the stored shape. Topic 0 is the event name when the contract sends one. */
export function decodeRpcEvent(raw: RawEvent): IndexedRpcEvent {
  const topics = Array.isArray(raw.topic) ? raw.topic.map(decodeScVal) : [];
  const head = topics[0];
  return {
    rpcEventId: raw.id,
    eventType: typeof head === "string" && head.length > 0 ? head : "contract_event",
    ledgerSequence: raw.ledger,
    txHash: raw.txHash ?? null,
    occurredAt: raw.ledgerClosedAt,
    payload: {
      topics: topics as unknown[],
      value: decodeScVal(raw.value),
    },
  };
}

export interface FetchRpcEventsResult {
  events: IndexedRpcEvent[];
  /** RPC response cursor after the last page (for diagnostics/resume tooling). */
  cursor: string;
  /** True when the walk stopped because a page cap was hit, not because history ran out. */
  truncated: boolean;
}

/**
 * Walks every available page for one contract, oldest first. Bounded
 * by `maxPages` so a pathological contract cannot loop forever; a
 * truncated walk is reported as such, never silently treated as
 * complete history.
 */
export async function fetchContractRpcEvents(
  contractId: string,
  deps: { getPage?: GetEventsPageFn; limit?: number; maxPages?: number; startLedger?: number } = {},
): Promise<FetchRpcEventsResult> {
  const getPage = deps.getPage ?? defaultGetEventsPage;
  const limit = deps.limit ?? 200;
  const maxPages = deps.maxPages ?? 50;
  const events: IndexedRpcEvent[] = [];
  let cursor: string | undefined;
  let lastCursor = "";
  for (let page = 0; page < maxPages; page++) {
    const res = await getPage({ contractId, cursor, startLedger: deps.startLedger, limit });
    lastCursor = res.cursor;
    for (const raw of res.events) events.push(decodeRpcEvent(raw));
    if (res.events.length < limit) return { events, cursor: lastCursor, truncated: false };
    cursor = res.cursor;
    if (!cursor) return { events, cursor: lastCursor, truncated: true };
  }
  return { events, cursor: lastCursor, truncated: true };
}

export interface IndexContractResult {
  contractId: string;
  fetched: number;
  inserted: number;
  truncated: boolean;
}

/**
 * Fetches and stores one contract's RPC events. Parties are filled
 * from the commitments cache when a row exists so party-scoped
 * streams (#541) and webhooks see them; the RPC event itself does not
 * name the parties.
 */
export async function indexContractEvents(
  contractId: string,
  deps: { getPage?: GetEventsPageFn; maxPages?: number } = {},
): Promise<IndexContractResult> {
  const { rows } = await pool.query<{
    buyer_address: string | null;
    cooperative_address: string | null;
    warehouse_address: string | null;
  }>(
    `SELECT buyer_address, cooperative_address, warehouse_address FROM commitments WHERE contract_id = $1`,
    [contractId],
  );
  const parties = rows[0] ?? null;
  const { events, truncated } = await fetchContractRpcEvents(contractId, deps);
  let inserted = 0;
  for (const e of events) {
    const row = await recordRpcEvent({
      contractId,
      rpcEventId: e.rpcEventId,
      eventType: e.eventType,
      ledgerSequence: e.ledgerSequence,
      txHash: e.txHash,
      occurredAt: e.occurredAt,
      payload: e.payload,
      buyerAddress: parties?.buyer_address ?? null,
      cooperativeAddress: parties?.cooperative_address ?? null,
      warehouseAddress: parties?.warehouse_address ?? null,
    });
    if (row) inserted++;
  }
  return { contractId, fetched: events.length, inserted, truncated };
}

/** Indexes every commitment in the cache. Used by the scheduled job; reports per-contract counts. */
export async function indexAllCachedContracts(
  deps: { getPage?: GetEventsPageFn; onProgress?: (r: IndexContractResult) => void } = {},
): Promise<IndexContractResult[]> {
  const { rows } = await pool.query<{ contract_id: string }>(
    `SELECT contract_id FROM commitments ORDER BY created_at, contract_id`,
  );
  const results: IndexContractResult[] = [];
  for (const { contract_id } of rows) {
    const result = await indexContractEvents(contract_id, deps);
    results.push(result);
    deps.onProgress?.(result);
  }
  return results;
}

export type { CommitmentEvent };
