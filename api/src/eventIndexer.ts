import { scValToNative, xdr, StrKey } from "@stellar/stellar-sdk";
import type { rpc } from "@stellar/stellar-sdk";
import { pool } from "./db/pool.js";
import { rebuildCommitmentProjection } from "./eventProjection.js";

/**
 * Contract event indexer (#539). Polls Soroban RPC `getEvents` for every
 * known escrow contract and any configured factory, stores decoded events in
 * Postgres with a durable cursor, and exposes lag behind the latest ledger.
 *
 * Events are keyed by (tx_hash, event_index) so re-reading a page after a
 * crash or restart is idempotent. A page of events and the cursor past it are
 * written in the same transaction, so a restart never leaves a gap.
 */

export interface RawRpcEvent {
  id: string;
  ledger: number;
  ledgerClosedAt?: string;
  txHash: string;
  contractId?: string;
  topic: Array<string | xdr.ScVal>;
  value: string | xdr.ScVal;
  eventIndex?: number;
}

export interface DecodedContractEvent {
  eventId: string;
  contractId: string;
  ledger: number;
  txHash: string;
  eventIndex: number;
  topic: unknown[];
  eventName: string;
  body: unknown;
  rawTopics: string[];
  rawData: string;
  ledgerClosedAt: string | null;
}

export interface EventPage {
  events: RawRpcEvent[];
  cursor: string | null;
  latestLedger: number;
}

export interface EventSource {
  health(): Promise<{ latestLedger: number; oldestLedger: number }>;
  page(request: { contractId: string; cursor?: string; startLedger?: number; limit: number }): Promise<EventPage>;
}

export type IndexerContractKind = "escrow" | "factory";

export interface IndexerContract {
  contract_id: string;
  kind: IndexerContractKind;
  discovered_from: string | null;
}

export function toPlain(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (value instanceof Map) {
    return Object.fromEntries([...value.entries()].map(([k, v]) => [String(toPlain(k)), toPlain(v)]));
  }
  if (Array.isArray(value)) return value.map(toPlain);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.tag === "string" && Object.keys(record).every((k) => k === "tag" || k === "values")) {
      const values = record.values;
      return values === undefined || (Array.isArray(values) && values.length === 0)
        ? record.tag
        : { [record.tag]: toPlain(values) };
    }
    return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, toPlain(v)]));
  }
  return value;
}

function decodeValue(value: string | xdr.ScVal | undefined): unknown {
  if (value === undefined) return null;
  const scVal = typeof value === "string" ? xdr.ScVal.fromXDR(value, "base64") : value;
  return toPlain(scValToNative(scVal));
}

function rawTopicList(event: RawRpcEvent): string[] {
  return (event.topic ?? []).map((t) => (typeof t === "string" ? t : t.toXDR("base64")));
}

function eventIndexFrom(raw: RawRpcEvent, fallback: number): number {
  if (typeof raw.eventIndex === "number" && Number.isInteger(raw.eventIndex)) return raw.eventIndex;
  const id = raw.id ?? "";
  // Soroban event ids are ordered tokens; the trailing numeric part is the
  // event's position. If an id has no numeric suffix, fall back to order.
  const parts = id.split("-").map((p) => p.trim()).filter((p) => /^\d+$/.test(p));
  if (parts.length > 0) {
    const last = Number(parts[parts.length - 1]);
    if (Number.isSafeInteger(last)) return last;
  }
  return fallback;
}

export function decodeRpcEvent(raw: RawRpcEvent, contractId: string, fallbackIndex = 0): DecodedContractEvent {
  const rawTopics = rawTopicList(raw);
  const topic = rawTopics.map((t) => decodeValue(t));
  const rawData = typeof raw.value === "string" ? raw.value : raw.value.toXDR("base64");
  const body = decodeValue(raw.value);
  const eventName = typeof topic[0] === "string" ? topic[0] : "<unrecognised>";
  return {
    eventId: raw.id,
    contractId,
    ledger: raw.ledger,
    txHash: raw.txHash,
    eventIndex: eventIndexFrom(raw, fallbackIndex),
    topic,
    eventName,
    body: body ?? {},
    rawTopics,
    rawData,
    ledgerClosedAt: raw.ledgerClosedAt ?? null,
  };
}

/** Adapts an rpc.Server-like object into the EventSource the ingester uses. */
export function rpcEventSource(
  serverLike: Pick<rpc.Server, "getEvents"> & Partial<Pick<rpc.Server, "getHealth" | "getLatestLedger">>,
): EventSource {
  return {
    async health() {
      if (typeof serverLike.getHealth === "function") {
        const h = await serverLike.getHealth();
        return { latestLedger: h.latestLedger, oldestLedger: h.oldestLedger };
      }
      const latest = typeof serverLike.getLatestLedger === "function"
        ? (await serverLike.getLatestLedger()).sequence
        : 0;
      return { latestLedger: latest, oldestLedger: Math.max(1, latest - 100_000) };
    },
    async page(request) {
      const filters = [{ type: "contract" as const, contractIds: [request.contractId] }];
      const response = request.cursor
        ? await serverLike.getEvents({ filters, cursor: request.cursor, limit: request.limit })
        : await serverLike.getEvents({ filters, startLedger: request.startLedger!, limit: request.limit });
      return {
        events: (response.events ?? []).map((event) => ({
          ...event,
          contractId: event.contractId?.toString?.() ?? request.contractId,
        })),
        cursor: response.cursor ?? null,
        latestLedger: response.latestLedger,
      };
    },
  };
}

function eventIndexFromDecoded(event: DecodedContractEvent): number | null {
  return Number.isInteger(event.eventIndex) ? event.eventIndex : null;
}

export async function addContract(
  contractId: string,
  kind: IndexerContractKind,
  discoveredFrom?: string | null,
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `INSERT INTO indexer_contracts (contract_id, kind, discovered_from)
     VALUES ($1, $2, $3) ON CONFLICT (contract_id) DO NOTHING`,
    [contractId, kind, discoveredFrom ?? null],
  );
  return (rowCount ?? 0) > 0;
}

export async function listIndexerContracts(): Promise<IndexerContract[]> {
  const { rows } = await pool.query<IndexerContract>(
    `SELECT contract_id, kind, discovered_from FROM indexer_contracts ORDER BY added_at, contract_id`,
  );
  return rows;
}

/** Adds every cached commitment contract and configured factory contract to the follow list. */
export async function syncKnownContracts(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let added = 0;
  const { rows } = await pool.query<{ contract_id: string }>(`SELECT contract_id FROM commitments`);
  for (const row of rows) {
    if (await addContract(row.contract_id, "escrow")) added += 1;
  }
  const rawFactories = [
    env.FACTORY_CONTRACT_IDS ?? "",
    env.STELLAR_FACTORY_CONTRACT_ID ?? "",
    env.HARVESTLOCK_FACTORY_CONTRACT_ID ?? "",
  ]
    .join(",")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const id of rawFactories) {
    if (StrKey.isValidContract(id) && (await addContract(id, "factory"))) added += 1;
  }
  return added;
}

export async function getCursor(contractId: string): Promise<{ lastLedger: number; cursor: string | null } | null> {
  const { rows } = await pool.query<{ last_ledger: string; cursor: string | null }>(
    `SELECT last_ledger, cursor FROM indexer_cursors WHERE contract_id = $1`,
    [contractId],
  );
  return rows[0] ? { lastLedger: Number(rows[0].last_ledger), cursor: rows[0].cursor } : null;
}

async function recordGap(contractId: string, from: number, to: number): Promise<void> {
  await pool.query(
    `INSERT INTO indexer_gaps (contract_id, from_ledger, to_ledger) VALUES ($1, $2, $3)
     ON CONFLICT (contract_id, from_ledger) DO UPDATE SET to_ledger = EXCLUDED.to_ledger`,
    [contractId, from, to],
  );
}

export interface StorePageResult {
  inserted: number;
  updated: number;
  unchanged: number;
}

/**
 * Stores one page of decoded events and advances the durable cursor in one
 * transaction. Idempotent on (tx_hash, event_index).
 */
export async function storePage(
  contractId: string,
  events: DecodedContractEvent[],
  position: { cursor: string | null; lastLedger: number },
): Promise<StorePageResult> {
  const client = await pool.connect();
  const result: StorePageResult = { inserted: 0, updated: 0, unchanged: 0 };
  try {
    await client.query("BEGIN");
    for (const event of events) {
      const idx = eventIndexFromDecoded(event);
      if (idx === null) {
        result.unchanged += 1;
        continue;
      }
      const { rows } = await client.query<{ inserted: boolean }>(
        `INSERT INTO contract_events
           (contract_id, event_id, ledger, tx_hash, event_index, topic, event_name, decoded_body,
            raw_topics, raw_data, ledger_closed_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9, $10, $11)
         ON CONFLICT (tx_hash, event_index) DO UPDATE SET
           contract_id = EXCLUDED.contract_id,
           event_id = EXCLUDED.event_id,
           ledger = EXCLUDED.ledger,
           topic = EXCLUDED.topic,
           event_name = EXCLUDED.event_name,
           decoded_body = EXCLUDED.decoded_body,
           raw_topics = EXCLUDED.raw_topics,
           raw_data = EXCLUDED.raw_data,
           ledger_closed_at = EXCLUDED.ledger_closed_at
         WHERE contract_events.raw_data IS DISTINCT FROM EXCLUDED.raw_data
            OR contract_events.raw_topics IS DISTINCT FROM EXCLUDED.raw_topics
            OR contract_events.decoded_body IS DISTINCT FROM EXCLUDED.decoded_body
            OR contract_events.topic IS DISTINCT FROM EXCLUDED.topic
            OR contract_events.ledger IS DISTINCT FROM EXCLUDED.ledger
         RETURNING (xmax = 0) AS inserted`,
        [
          event.contractId || contractId,
          event.eventId,
          event.ledger,
          event.txHash,
          idx,
          JSON.stringify(event.topic),
          event.eventName,
          JSON.stringify(event.body ?? {}),
          event.rawTopics,
          event.rawData,
          event.ledgerClosedAt,
        ],
      );
      if (rows.length === 0) result.unchanged += 1;
      else if (rows[0]!.inserted) result.inserted += 1;
      else result.updated += 1;
    }
    await client.query(
      `INSERT INTO indexer_cursors (contract_id, last_ledger, cursor, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (contract_id) DO UPDATE SET
         last_ledger = GREATEST(indexer_cursors.last_ledger, EXCLUDED.last_ledger),
         cursor = EXCLUDED.cursor,
         updated_at = now()`,
      [contractId, position.lastLedger, position.cursor],
    );
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export interface IngestOptions {
  fromLedger?: number;
  limit?: number;
  log?: (line: string) => void;
}

export interface IngestResult extends StorePageResult {
  pages: number;
  lastLedger: number;
  gap: { from: number; to: number } | null;
  discovered: string[];
}

export async function ingestContract(
  source: EventSource,
  contract: { id: string; kind: IndexerContractKind },
  options: IngestOptions = {},
): Promise<IngestResult> {
  const log = options.log ?? (() => {});
  const limit = options.limit ?? 200;
  const health = await source.health();
  const saved = await getCursor(contract.id);

  let cursor: string | undefined = saved?.cursor ?? undefined;
  let startLedger: number;
  let gap: IngestResult["gap"] = null;

  if (saved) {
    startLedger = saved.lastLedger + 1;
    if (startLedger < health.oldestLedger) {
      gap = { from: startLedger, to: health.oldestLedger - 1 };
      await recordGap(contract.id, gap.from, gap.to);
      log(`gap: ledgers ${gap.from}..${gap.to} are no longer retained by the RPC`);
      startLedger = health.oldestLedger;
      cursor = undefined;
    }
  } else {
    startLedger = options.fromLedger ?? health.oldestLedger;
    if (startLedger < health.oldestLedger) {
      throw new Error(
        `ledger ${startLedger} is older than the RPC retains (oldest: ${health.oldestLedger})`,
      );
    }
  }

  const total: StorePageResult = { inserted: 0, updated: 0, unchanged: 0 };
  const discovered: string[] = [];
  let pages = 0;
  let lastLedger = saved?.lastLedger ?? startLedger - 1;

  for (;;) {
    const page = await source.page({
      contractId: contract.id,
      cursor,
      startLedger: cursor ? undefined : startLedger,
      limit,
    });
    pages += 1;
    const decoded = page.events.map((raw, i) => decodeRpcEvent(raw, raw.contractId ?? contract.id, i));
    const caughtUp = page.events.length < limit;
    lastLedger = caughtUp
      ? Math.max(lastLedger, page.latestLedger)
      : Math.max(lastLedger, ...decoded.map((e) => e.ledger));

    const stored = await storePage(contract.id, decoded, { cursor: page.cursor ?? cursor ?? null, lastLedger });
    total.inserted += stored.inserted;
    total.updated += stored.updated;
    total.unchanged += stored.unchanged;

    if (contract.kind === "factory") {
      for (const event of decoded) {
        if (event.eventName !== "escrow_rolled_over") continue;
        const newEscrow = typeof event.topic[2] === "string"
          ? event.topic[2]
          : (event.body as { new_escrow?: unknown })?.new_escrow;
        if (typeof newEscrow === "string" && StrKey.isValidContract(newEscrow)) {
          if (await addContract(newEscrow, "escrow", contract.id)) discovered.push(newEscrow);
        }
      }
    }

    log(`page ${pages}: ${decoded.length} event(s), ${stored.inserted} new`);
    if (caughtUp || !page.cursor || page.cursor === cursor) break;
    cursor = page.cursor;
  }

  if (contract.kind === "escrow") {
    await rebuildCommitmentProjection(contract.id).catch(() => {
      // A contract whose events do not include initialize terms yet simply has
      // no projected row; the index itself remains complete.
    });
  }
  return { ...total, pages, lastLedger, gap, discovered };
}

export async function updateIngestStatus(input: {
  lastIndexedLedger: number | null;
  latestLedger: number | null;
  lastError?: string | null;
}): Promise<void> {
  await pool.query(
    `INSERT INTO event_ingest_status (id, last_indexed_ledger, latest_ledger, last_run_at, last_error)
     VALUES (1, $1, $2, now(), $3)
     ON CONFLICT (id) DO UPDATE SET
       last_indexed_ledger = EXCLUDED.last_indexed_ledger,
       latest_ledger = EXCLUDED.latest_ledger,
       last_run_at = now(),
       last_error = EXCLUDED.last_error`,
    [input.lastIndexedLedger, input.latestLedger, input.lastError ?? null],
  );
}

export interface EventIndexerHealth {
  lastIndexedLedger: number | null;
  latestLedger: number | null;
  lagLedgers: number | null;
  lastRunAt: string | null;
  lastError: string | null;
}

export async function getEventIndexerHealth(): Promise<EventIndexerHealth | null> {
  const { rows } = await pool.query<{
    last_indexed_ledger: string | null;
    latest_ledger: string | null;
    last_run_at: Date | null;
    last_error: string | null;
  }>(`SELECT last_indexed_ledger, latest_ledger, last_run_at, last_error FROM event_ingest_status WHERE id = 1`);
  const row = rows[0];
  if (!row) return null;
  const lastIndexed = row.last_indexed_ledger === null ? null : Number(row.last_indexed_ledger);
  const latest = row.latest_ledger === null ? null : Number(row.latest_ledger);
  return {
    lastIndexedLedger: lastIndexed,
    latestLedger: latest,
    lagLedgers: lastIndexed !== null && latest !== null ? Math.max(0, latest - lastIndexed) : null,
    lastRunAt: row.last_run_at ? new Date(row.last_run_at).toISOString() : null,
    lastError: row.last_error,
  };
}

export interface IndexerRoundResult {
  contracts: number;
  inserted: number;
  updated: number;
  discovered: string[];
  failures: Array<{ contractId: string; error: string }>;
}

/** One ingestion round over every followed contract, including newly discovered ones. */
export async function runIndexerRound(source: EventSource, options: IngestOptions = {}): Promise<IndexerRoundResult> {
  await syncKnownContracts();
  const result: IndexerRoundResult = {
    contracts: 0,
    inserted: 0,
    updated: 0,
    discovered: [],
    failures: [],
  };
  const done = new Set<string>();
  let lastError: string | null = null;
  try {
    for (;;) {
      const todo = (await listIndexerContracts()).filter((c) => !done.has(c.contract_id));
      if (todo.length === 0) break;
      for (const contract of todo) {
        done.add(contract.contract_id);
        result.contracts += 1;
        try {
          const ingested = await ingestContract(source, { id: contract.contract_id, kind: contract.kind }, options);
          result.inserted += ingested.inserted;
          result.updated += ingested.updated;
          result.discovered.push(...ingested.discovered);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          lastError = message;
          result.failures.push({ contractId: contract.contract_id, error: message });
          options.log?.(`${contract.contract_id}: ${message}`);
        }
      }
    }
    const health = await source.health();
    const cursorRes = await pool.query<{ min: string | null; max: string | null }>(
      `SELECT MIN(last_ledger)::text AS min, MAX(last_ledger)::text AS max FROM indexer_cursors`,
    );
    const lastIndexed = cursorRes.rows[0]?.min === null || cursorRes.rows[0]?.min === undefined
      ? health.latestLedger
      : Number(cursorRes.rows[0].min);
    await updateIngestStatus({
      lastIndexedLedger: lastIndexed,
      latestLedger: health.latestLedger,
      lastError,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await updateIngestStatus({ lastIndexedLedger: null, latestLedger: null, lastError: message });
    throw err;
  }
  return result;
}

export interface EventIndexerHandle {
  stop: () => void;
}

/** Polls the RPC every intervalMs until stop() is called. */
export function startEventIndexer(
  source: EventSource,
  opts: { intervalMs?: number; log?: (line: string) => void } = {},
): EventIndexerHandle {
  const intervalMs = opts.intervalMs ?? 15_000;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const tick = async () => {
    if (stopped) return;
    try {
      const result = await runIndexerRound(source, { log: opts.log });
      opts.log?.(
        `indexer round: ${result.contracts} contract(s), ${result.inserted} new event(s), ${result.failures.length} failure(s)`,
      );
    } catch (err) {
      opts.log?.(`indexer round failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };

  void tick();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
