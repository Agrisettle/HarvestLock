import { EventEmitter } from "node:events";
import type { PoolClient } from "pg";
import { pool, onBeforePoolEnd } from "../db/pool.js";
import type { Commitment } from "../stellar/client.js";

/**
 * The commitment event log (#541-#544): the append-only record every
 * downstream surface reads. SSE streams it, outbound webhooks fan out
 * from it, the backfill (#543) rebuilds it, and each new event
 * recalculates the deadline schedule (#544, see hooks.ts).
 *
 * Three writers, one table:
 *  - `observed` — a status transition this API witnessed on a chain
 *    read (the same observation point that refreshes the commitments
 *    cache, reputation and SMS events). No RPC id exists for these.
 *  - `rpc` — events pulled from the chain via `getEvents` by the
 *    indexer/backfill, deduplicated by their RPC event id.
 *  - `snapshot` — synthesised by the backfill where real history is
 *    unavailable: the commitment's state at backfill time, marking
 *    where real history begins (#543). At most one per contract.
 *
 * `id` is a global identity sequence and doubles as the SSE
 * Last-Event-ID cursor (#541): a reconnecting client sends the last
 * id it saw and gets every event after it, with no gap and no repeat.
 */

export type EventSource = "rpc" | "observed" | "snapshot";

export interface CommitmentEvent {
  /** Global sequence number; also the SSE event id. */
  id: string;
  contractId: string;
  buyerAddress: string | null;
  cooperativeAddress: string | null;
  warehouseAddress: string | null;
  eventType: string;
  source: EventSource;
  rpcEventId: string | null;
  ledgerSequence: string | null;
  txHash: string | null;
  statusFrom: string | null;
  statusTo: string | null;
  payload: Record<string, unknown>;
  occurredAt: string;
  createdAt: string;
}

interface EventRow {
  id: string;
  contract_id: string;
  buyer_address: string | null;
  cooperative_address: string | null;
  warehouse_address: string | null;
  event_type: string;
  source: EventSource;
  rpc_event_id: string | null;
  ledger_sequence: string | null;
  tx_hash: string | null;
  status_from: string | null;
  status_to: string | null;
  payload: Record<string, unknown>;
  occurred_at: Date;
  created_at: Date;
}

function toEvent(r: EventRow): CommitmentEvent {
  return {
    id: r.id,
    contractId: r.contract_id,
    buyerAddress: r.buyer_address,
    cooperativeAddress: r.cooperative_address,
    warehouseAddress: r.warehouse_address,
    eventType: r.event_type,
    source: r.source,
    rpcEventId: r.rpc_event_id,
    ledgerSequence: r.ledger_sequence,
    txHash: r.tx_hash,
    statusFrom: r.status_from,
    statusTo: r.status_to,
    payload: r.payload ?? {},
    occurredAt: r.occurred_at.toISOString(),
    createdAt: r.created_at.toISOString(),
  };
}

/**
 * In-process fan-out for SSE (#541). Publishers emit here immediately
 * after commit; other API instances emit here when their Postgres
 * LISTEN client sees the `commitment_events` notification the writer
 * sent. A subscriber may receive the same event twice that way (its
 * own instance's local emit plus the NOTIFY echo) — subscribers dedupe
 * by `id`, which the SSE writer does via its last-sent cursor.
 */
export const commitmentEventBus = new EventEmitter();
commitmentEventBus.setMaxListeners(0);

export function subscribeCommitmentEvents(
  listener: (event: CommitmentEvent) => void,
): () => void {
  commitmentEventBus.on("event", listener);
  ensureNotifier();
  return () => {
    commitmentEventBus.off("event", listener);
  };
}

function publish(event: CommitmentEvent): void {
  rememberLocalPublish(event.id);
  commitmentEventBus.emit("event", event);
}

let notifierStarted = false;
let notifierClient: PoolClient | null = null;

/**
 * Events this process published locally. The writer both emits locally
 * and sends pg_notify; the process's own LISTEN connection then sees
 * the echo. Remembering recent ids lets handleNotification ignore that
 * echo, so every subscriber (SSE writer, webhook fan-out, deadline
 * recompute) sees a local event exactly once. Cross-instance
 * notifications are not in this set and still fan out normally.
 */
const LOCAL_ECHO_TTL_MS = 30_000;
const localPublishes = new Map<string, NodeJS.Timeout>();

function rememberLocalPublish(id: string): void {
  const existing = localPublishes.get(id);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => localPublishes.delete(id), LOCAL_ECHO_TTL_MS);
  timer.unref?.();
  localPublishes.set(id, timer);
}

function forgetLocalPublish(id: string): boolean {
  const timer = localPublishes.get(id);
  if (!timer) return false;
  clearTimeout(timer);
  localPublishes.delete(id);
  return true;
}

/**
 * One LISTEN connection for the process, started lazily on first SSE
 * subscription. Best-effort by design: if Postgres is unreachable the
 * stream still works for events published by this instance, and the
 * next subscription retries. `unref` so a forgotten listener never
 * keeps a shutting-down process alive.
 */
function ensureNotifier(): void {
  if (notifierStarted) return;
  notifierStarted = true;
  void (async () => {
    try {
      const client = await pool.connect();
      notifierClient = client;
      client.on("notification", (msg) => {
        if (msg.channel !== "commitment_events" || !msg.payload) return;
        void handleNotification(msg.payload).catch(() => undefined);
      });
      client.on("error", () => {
        notifierClient?.release(true);
        notifierClient = null;
        notifierStarted = false;
      });
      await client.query("LISTEN commitment_events");
      (client as unknown as { _socket?: { unref?: () => void } })._socket?.unref?.();
    } catch {
      notifierStarted = false;
      notifierClient = null;
    }
  })();
}

/**
 * Releases the LISTEN client. MUST run before pool.end() at shutdown:
 * a checked-out LISTEN connection would otherwise block the pool
 * drain forever. Idempotent; a later subscription restarts it.
 */
export async function closeEventNotifier(): Promise<void> {
  const client = notifierClient;
  notifierClient = null;
  notifierStarted = false;
  if (!client) return;
  client.removeAllListeners();
  try {
    await client.query("UNLISTEN commitment_events").catch(() => undefined);
  } finally {
    client.release(true);
  }
}

// Release the LISTEN client whenever the pool is ended, by any caller.
onBeforePoolEnd(closeEventNotifier);

async function handleNotification(payload: string): Promise<void> {
  let parsed: { id?: unknown };
  try {
    parsed = JSON.parse(payload) as { id?: unknown };
  } catch {
    return;
  }
  if (typeof parsed.id !== "string") return;
  // Ignore the echo of an event this process already published locally.
  if (forgetLocalPublish(parsed.id)) return;
  const event = await getEventById(parsed.id);
  if (event) publish(event);
}

async function notify(event: CommitmentEvent): Promise<void> {
  try {
    await pool.query("SELECT pg_notify('commitment_events', $1)", [
      JSON.stringify({ id: event.id, contractId: event.contractId, eventType: event.eventType }),
    ]);
  } catch {
    // Cross-instance delivery is a nicety on top of the local emit;
    // a failed NOTIFY must not fail the write that already committed.
  }
}

/** The serialisable snapshot of a commitment view carried by observed/snapshot events. */
export function commitmentSnapshot(c: Commitment): Record<string, unknown> {
  return {
    status: c.status,
    buyer: c.buyer,
    cooperative: c.cooperative,
    warehouse_operator: c.warehouse_operator,
    total_amount: c.total_amount.toString(),
    advance1_bps: c.advance1_bps,
    advance2_bps: c.advance2_bps,
    delivery_deadline: c.delivery_deadline.toString(),
    advance1_deadline: c.advance1_deadline.toString(),
    advance1_claimed: c.advance1_claimed,
    advance1_expired: c.advance1_expired,
    advance2_deadline: c.advance2_deadline.toString(),
    advance2_claimed: c.advance2_claimed,
    advance2_expired: c.advance2_expired,
    remainder_deadline: c.remainder_deadline.toString(),
    remainder_funded: c.remainder_funded,
    fx_resolved: c.fx_resolved,
    fx_shortfall_amount: c.fx_shortfall_amount.toString(),
    fx_shortfall_funded: c.fx_shortfall_funded,
    fx_shortfall_deadline: c.fx_shortfall_deadline.toString(),
    dispute_deadline: c.dispute_deadline.toString(),
  };
}

export interface ObservedEventInput {
  contractId: string;
  previousStatus: string | null;
  commitment: Commitment;
}

/**
 * Records a witnessed status transition. Returns the inserted event,
 * or null when nothing changed (same status as the last observed
 * event) — the steady-state case on every GET. Serialised per
 * contract with an advisory lock, so concurrent observations of the
 * same transition insert exactly once.
 */
export async function recordObservedEvent(input: ObservedEventInput): Promise<CommitmentEvent | null> {
  const { contractId, previousStatus, commitment } = input;
  if (previousStatus !== null && previousStatus === commitment.status) return null;
  const client = await pool.connect();
  let inserted: CommitmentEvent | null = null;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`events:${contractId}`]);
    const { rows: last } = await client.query<EventRow>(
      `SELECT * FROM commitment_events
        WHERE contract_id = $1 AND source = 'observed'
        ORDER BY id DESC LIMIT 1`,
      [contractId],
    );
    if (last[0]?.status_to === commitment.status) {
      await client.query("COMMIT");
      return null;
    }
    const { rows } = await client.query<EventRow>(
      `INSERT INTO commitment_events
         (contract_id, buyer_address, cooperative_address, warehouse_address,
          event_type, source, status_from, status_to, payload)
       VALUES ($1, $2, $3, $4, 'status_changed', 'observed', $5, $6, $7)
       RETURNING *`,
      [
        contractId,
        commitment.buyer,
        commitment.cooperative,
        commitment.warehouse_operator,
        previousStatus,
        commitment.status,
        JSON.stringify(commitmentSnapshot(commitment)),
      ],
    );
    inserted = rows[0] ? toEvent(rows[0]) : null;
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  if (inserted) {
    publish(inserted);
    void notify(inserted);
  }
  return inserted;
}

export interface RpcEventInput {
  contractId: string;
  rpcEventId: string;
  eventType: string;
  ledgerSequence: number;
  txHash: string | null;
  occurredAt: string;
  payload: Record<string, unknown>;
  buyerAddress?: string | null;
  cooperativeAddress?: string | null;
  warehouseAddress?: string | null;
}

/** Inserts one RPC-sourced event; a re-indexed duplicate returns null. */
export async function recordRpcEvent(input: RpcEventInput): Promise<CommitmentEvent | null> {
  const { rows } = await pool.query<EventRow>(
    `INSERT INTO commitment_events
       (contract_id, buyer_address, cooperative_address, warehouse_address,
        event_type, source, rpc_event_id, ledger_sequence, tx_hash, payload, occurred_at)
     VALUES ($1, $2, $3, $4, $5, 'rpc', $6, $7, $8, $9, $10)
     ON CONFLICT (contract_id, rpc_event_id) WHERE rpc_event_id IS NOT NULL DO NOTHING
     RETURNING *`,
    [
      input.contractId,
      input.buyerAddress ?? null,
      input.cooperativeAddress ?? null,
      input.warehouseAddress ?? null,
      input.eventType,
      input.rpcEventId,
      input.ledgerSequence,
      input.txHash,
      JSON.stringify(input.payload),
      input.occurredAt,
    ],
  );
  const inserted = rows[0] ? toEvent(rows[0]) : null;
  if (inserted) {
    publish(inserted);
    void notify(inserted);
  }
  return inserted;
}

/**
 * Inserts the backfill snapshot (#543): the commitment's state at
 * backfill time, marking where real history begins. Idempotent — the
 * partial unique index allows one snapshot per contract, so a second
 * backfill returns null and the original boundary stands.
 */
export async function recordSnapshotEvent(input: {
  contractId: string;
  commitment: Commitment;
  ledgerSequence?: number | null;
  note?: string;
}): Promise<CommitmentEvent | null> {
  const { rows } = await pool.query<EventRow>(
    `INSERT INTO commitment_events
       (contract_id, buyer_address, cooperative_address, warehouse_address,
        event_type, source, ledger_sequence, status_to, payload)
     VALUES ($1, $2, $3, $4, 'snapshot', 'snapshot', $5, $6, $7)
     ON CONFLICT (contract_id) WHERE event_type = 'snapshot' DO NOTHING
     RETURNING *`,
    [
      input.contractId,
      input.commitment.buyer,
      input.commitment.cooperative,
      input.commitment.warehouse_operator,
      input.ledgerSequence ?? null,
      input.commitment.status,
      JSON.stringify({
        note: input.note ?? "State snapshot synthesised by backfill; events before this point may be unavailable from RPC retention.",
        commitment: commitmentSnapshot(input.commitment),
      }),
    ],
  );
  const inserted = rows[0] ? toEvent(rows[0]) : null;
  if (inserted) {
    publish(inserted);
    void notify(inserted);
  }
  return inserted;
}

export async function getEventById(id: string): Promise<CommitmentEvent | null> {
  const { rows } = await pool.query<EventRow>(`SELECT * FROM commitment_events WHERE id = $1`, [id]);
  return rows[0] ? toEvent(rows[0]) : null;
}

export type EventScope =
  | { kind: "contract"; contractId: string }
  | { kind: "party"; address: string };

const SCOPE_WHERE: Record<EventScope["kind"], string> = {
  contract: "contract_id = $1",
  party: "(buyer_address = $1 OR cooperative_address = $1 OR warehouse_address = $1)",
};

/** Every event in scope with sequence > `afterId`, oldest first, capped at `limit`. */
export async function listEventsAfter(scope: EventScope, afterId: number, limit = 500): Promise<CommitmentEvent[]> {
  const param = scope.kind === "contract" ? scope.contractId : scope.address;
  const { rows } = await pool.query<EventRow>(
    `SELECT * FROM commitment_events
      WHERE ${SCOPE_WHERE[scope.kind]} AND id > $2
      ORDER BY id LIMIT $3`,
    [param, afterId, Math.min(Math.max(Math.floor(limit) || 1, 1), 5000)],
  );
  return rows.map(toEvent);
}

export async function listEventsForContract(contractId: string, limit = 500): Promise<CommitmentEvent[]> {
  return listEventsAfter({ kind: "contract", contractId }, 0, limit);
}

/** The sequence head for a scope (0 when the scope has no events yet). */
export async function latestEventId(scope: EventScope): Promise<number> {
  const param = scope.kind === "contract" ? scope.contractId : scope.address;
  const { rows } = await pool.query<{ id: string | null }>(
    `SELECT max(id) AS id FROM commitment_events WHERE ${SCOPE_WHERE[scope.kind]}`,
    [param],
  );
  return rows[0]?.id ? Number(rows[0].id) : 0;
}
