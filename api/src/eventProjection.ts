import { pool } from "./db/pool.js";
import type { Commitment } from "./stellar/client.js";
import type { CommitmentRow } from "./db/commitments.js";

/**
 * Event-sourced commitments projection (#540).
 *
 * The reducer folds decoded contract events into a commitment row. Replay
 * deletes the cached rows and rebuilds them from `contract_events`; live
 * chain reads are only used by the verification job to compare the
 * projection against the contract.
 *
 * The escrow contract's own `commitment_created` event carries only metadata
 * (crop, region, season, agreement hash), so the immutable terms are recorded
 * as a `commitment_initialized` event when the API validates an initialize
 * request. That keeps the event log the single source of the full row.
 */

export interface ProjectionEvent {
  eventId: string;
  contractId: string;
  ledger: number;
  txHash: string;
  eventIndex: number;
  topic: unknown[];
  eventName: string;
  body: Record<string, unknown>;
  ledgerClosedAt?: string | null;
}

export interface CommitmentProjection {
  contractId: string;
  buyerAddress: string | null;
  cooperativeAddress: string | null;
  warehouseAddress: string | null;
  tokenAddress: string | null;
  totalAmount: string | null;
  advance1Bps: number | null;
  advance2Bps: number | null;
  claimWindowSecs: string | null;
  contractedQuantity: number | null;
  status: string | null;
  // Extra event-derived state useful to verification/inspection.
  meta: { crop?: string; region?: string; season?: string; agreementHash?: string } | null;
  deliveredQuantity: number | null;
  gradeIndex: number | null;
  settlementBps: number | null;
  buyerReassignedTo: string | null;
  eventCount: number;
  lastLedger: number | null;
}

export function emptyProjection(): CommitmentProjection {
  return {
    contractId: "",
    buyerAddress: null,
    cooperativeAddress: null,
    warehouseAddress: null,
    tokenAddress: null,
    totalAmount: null,
    advance1Bps: null,
    advance2Bps: null,
    claimWindowSecs: null,
    contractedQuantity: null,
    status: null,
    meta: null,
    deliveredQuantity: null,
    gradeIndex: null,
    settlementBps: null,
    buyerReassignedTo: null,
    eventCount: 0,
    lastLedger: null,
  };
}

const str = (v: unknown): string | null => (v === undefined || v === null ? null : String(v));
const statusValue = (v: unknown): string | null => {
  if (Array.isArray(v)) return v.length > 0 ? str(v[0]) : null;
  if (v && typeof v === "object") {
    const entries = Object.values(v as Record<string, unknown>);
    return entries.length > 0 ? str(entries[0]) : null;
  }
  return str(v);
};
const num = (v: unknown): number | null => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function bodyOf(event: ProjectionEvent): Record<string, unknown> {
  if (event.body && typeof event.body === "object" && !Array.isArray(event.body)) return event.body;
  return {};
}

function topic(event: ProjectionEvent, index: number): unknown {
  return Array.isArray(event.topic) ? event.topic[index] : undefined;
}

/** Applies one decoded event to a projection state. Mutates and returns state. */
export function applyProjectionEvent(state: CommitmentProjection, event: ProjectionEvent): void {
  state.eventCount += 1;
  state.lastLedger = event.ledger;
  const body = bodyOf(event);
  switch (event.eventName) {
    case "commitment_initialized": {
      state.contractId = event.contractId;
      state.buyerAddress = str(body.buyer) ?? state.buyerAddress;
      state.cooperativeAddress = str(body.cooperative) ?? str(body.cooperative_address) ?? state.cooperativeAddress;
      state.warehouseAddress = str(body.warehouse_operator) ?? str(body.warehouse_address) ?? state.warehouseAddress;
      state.tokenAddress = str(body.token) ?? str(body.token_address) ?? state.tokenAddress;
      state.totalAmount = str(body.total_amount) ?? str(body.totalAmount) ?? state.totalAmount;
      state.advance1Bps = num(body.advance1_bps ?? body.advance1Bps) ?? state.advance1Bps;
      state.advance2Bps = num(body.advance2_bps ?? body.advance2Bps) ?? state.advance2Bps;
      state.claimWindowSecs = str(body.claim_window_secs) ?? str(body.claimWindowSecs) ?? state.claimWindowSecs;
      state.contractedQuantity = num(body.contracted_quantity ?? body.contractedQuantity) ?? state.contractedQuantity;
      state.status ??= "Draft";
      break;
    }
    case "commitment_created": {
      state.contractId = event.contractId;
      state.status ??= "Draft";
      const meta = body.meta;
      if (meta && typeof meta === "object" && !Array.isArray(meta)) {
        const m = meta as Record<string, unknown>;
        state.meta = {
          crop: str(m.crop) ?? undefined,
          region: str(m.region) ?? undefined,
          season: str(m.season) ?? undefined,
          agreementHash: str(m.agreement_hash) ?? undefined,
        };
      }
      // Some factory/contract versions carry the full parties/terms inline.
      state.buyerAddress ??= str(body.buyer);
      state.cooperativeAddress ??= str(body.cooperative);
      state.warehouseAddress ??= str(body.warehouse_operator);
      state.tokenAddress ??= str(body.token);
      state.totalAmount ??= str(body.total_amount);
      state.advance1Bps ??= num(body.advance1_bps);
      state.advance2Bps ??= num(body.advance2_bps);
      state.claimWindowSecs ??= str(body.claim_window_secs);
      state.contractedQuantity ??= num(body.contracted_quantity);
      break;
    }
    case "status_changed": {
      state.status = statusValue(topic(event, 2)) ?? statusValue(body.to) ?? state.status;
      break;
    }
    case "buyer_reassigned": {
      const next = str(topic(event, 2)) ?? str(body.new_buyer);
      if (next) {
        state.buyerAddress = next;
        state.buyerReassignedTo = next;
      }
      break;
    }
    case "delivery_confirmed": {
      state.gradeIndex = num(topic(event, 1)) ?? num(body.grade_index) ?? state.gradeIndex;
      state.deliveredQuantity = num(body.delivered_quantity) ?? state.deliveredQuantity;
      state.settlementBps = num(body.settlement_bps) ?? state.settlementBps;
      break;
    }
    default:
      break;
  }
}

export function foldCommitment(contractId: string, events: ProjectionEvent[]): CommitmentProjection {
  const state = emptyProjection();
  state.contractId = contractId;
  for (const event of events) applyProjectionEvent(state, event);
  return state;
}

export async function loadContractEvents(contractId: string): Promise<ProjectionEvent[]> {
  const { rows } = await pool.query<{
    event_id: string;
    contract_id: string;
    ledger: string;
    tx_hash: string;
    event_index: number;
    topic: unknown;
    event_name: string;
    decoded_body: unknown;
    ledger_closed_at: Date | null;
  }>(
    `SELECT event_id, contract_id, ledger, tx_hash, event_index, topic, event_name, decoded_body, ledger_closed_at
     FROM contract_events
     WHERE contract_id = $1
     ORDER BY ledger, event_index, id`,
    [contractId],
  );
  return rows.map((row) => ({
    eventId: row.event_id,
    contractId: row.contract_id,
    ledger: Number(row.ledger),
    txHash: row.tx_hash,
    eventIndex: row.event_index,
    topic: typeof row.topic === "string" ? JSON.parse(row.topic) : (row.topic as unknown[]),
    eventName: row.event_name,
    body:
      typeof row.decoded_body === "string"
        ? (JSON.parse(row.decoded_body) as Record<string, unknown>)
        : ((row.decoded_body as Record<string, unknown>) ?? {}),
    ledgerClosedAt: row.ledger_closed_at ? new Date(row.ledger_closed_at).toISOString() : null,
  }));
}

export function projectionHasTerms(state: CommitmentProjection): boolean {
  return Boolean(
    state.buyerAddress &&
      state.cooperativeAddress &&
      state.warehouseAddress &&
      state.tokenAddress &&
      state.totalAmount &&
      state.advance1Bps !== null &&
      state.advance2Bps !== null &&
      state.claimWindowSecs &&
      state.contractedQuantity !== null &&
      state.status,
  );
}

async function upsertProjectedRow(state: CommitmentProjection): Promise<void> {
  await pool.query(
    `INSERT INTO commitments
       (contract_id, buyer_address, cooperative_address, warehouse_address, token_address,
        total_amount, advance1_bps, advance2_bps, claim_window_secs, contracted_quantity, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (contract_id) DO UPDATE SET
       buyer_address = EXCLUDED.buyer_address,
       cooperative_address = EXCLUDED.cooperative_address,
       warehouse_address = EXCLUDED.warehouse_address,
       token_address = EXCLUDED.token_address,
       total_amount = EXCLUDED.total_amount,
       advance1_bps = EXCLUDED.advance1_bps,
       advance2_bps = EXCLUDED.advance2_bps,
       claim_window_secs = EXCLUDED.claim_window_secs,
       contracted_quantity = EXCLUDED.contracted_quantity,
       status = EXCLUDED.status,
       updated_at = now()`,
    [
      state.contractId,
      state.buyerAddress,
      state.cooperativeAddress,
      state.warehouseAddress,
      state.tokenAddress,
      state.totalAmount,
      state.advance1Bps,
      state.advance2Bps,
      state.claimWindowSecs,
      state.contractedQuantity,
      state.status,
    ],
  );
}

/** Rebuilds one contract's cached row from its stored events. Returns null when terms are absent. */
export async function rebuildCommitmentProjection(contractId: string): Promise<CommitmentProjection | null> {
  const events = await loadContractEvents(contractId);
  if (events.length === 0) return null;
  const state = foldCommitment(contractId, events);
  if (!projectionHasTerms(state)) return state;
  await upsertProjectedRow(state);
  return state;
}

export interface ReplayResult {
  contracts: number;
  rows: number;
  skipped: string[];
}

/**
 * Rebuilds the commitments cache from scratch from `contract_events`.
 * `contractId` limits the rebuild to one contract; otherwise every cached
 * row is deleted first and reconstructed from the event log.
 */
export async function replayCommitments(opts: { contractId?: string } = {}): Promise<ReplayResult> {
  const client = await pool.connect();
  const result: ReplayResult = { contracts: 0, rows: 0, skipped: [] };
  try {
    await client.query("BEGIN");
    if (opts.contractId) {
      await client.query(`DELETE FROM commitments WHERE contract_id = $1`, [opts.contractId]);
    } else {
      await client.query(`DELETE FROM commitments`);
    }
    const contractsRes = opts.contractId
      ? { rows: [{ contract_id: opts.contractId }] }
      : await client.query<{ contract_id: string }>(
          `SELECT DISTINCT contract_id FROM contract_events ORDER BY contract_id`,
        );
    for (const { contract_id } of contractsRes.rows) {
      result.contracts += 1;
      const eventsRes = await client.query<{
        event_id: string;
        contract_id: string;
        ledger: string;
        tx_hash: string;
        event_index: number;
        topic: unknown;
        event_name: string;
        decoded_body: unknown;
        ledger_closed_at: Date | null;
      }>(
        `SELECT event_id, contract_id, ledger, tx_hash, event_index, topic, event_name, decoded_body, ledger_closed_at
         FROM contract_events
         WHERE contract_id = $1
         ORDER BY ledger, event_index, id`,
        [contract_id],
      );
      const events: ProjectionEvent[] = eventsRes.rows.map((row) => ({
        eventId: row.event_id,
        contractId: row.contract_id,
        ledger: Number(row.ledger),
        txHash: row.tx_hash,
        eventIndex: row.event_index,
        topic: typeof row.topic === "string" ? JSON.parse(row.topic) : (row.topic as unknown[]),
        eventName: row.event_name,
        body:
          typeof row.decoded_body === "string"
            ? (JSON.parse(row.decoded_body) as Record<string, unknown>)
            : ((row.decoded_body as Record<string, unknown>) ?? {}),
      }));
      if (events.length === 0) {
        result.skipped.push(contract_id);
        continue;
      }
      const state = foldCommitment(contract_id, events);
      if (!projectionHasTerms(state)) {
        result.skipped.push(contract_id);
        continue;
      }
      await client.query(
        `INSERT INTO commitments
           (contract_id, buyer_address, cooperative_address, warehouse_address, token_address,
            total_amount, advance1_bps, advance2_bps, claim_window_secs, contracted_quantity, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (contract_id) DO UPDATE SET
           buyer_address = EXCLUDED.buyer_address,
           cooperative_address = EXCLUDED.cooperative_address,
           warehouse_address = EXCLUDED.warehouse_address,
           token_address = EXCLUDED.token_address,
           total_amount = EXCLUDED.total_amount,
           advance1_bps = EXCLUDED.advance1_bps,
           advance2_bps = EXCLUDED.advance2_bps,
           claim_window_secs = EXCLUDED.claim_window_secs,
           contracted_quantity = EXCLUDED.contracted_quantity,
           status = EXCLUDED.status,
           updated_at = now()`,
        [
          state.contractId,
          state.buyerAddress,
          state.cooperativeAddress,
          state.warehouseAddress,
          state.tokenAddress,
          state.totalAmount,
          state.advance1Bps,
          state.advance2Bps,
          state.claimWindowSecs,
          state.contractedQuantity,
          state.status,
        ],
      );
      result.rows += 1;
    }
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Records the initialize request as a decoded event so replay can reconstruct
 * the immutable terms that the on-chain `commitment_created` event omits.
 */
export async function recordInitializeEvent(
  contractId: string,
  terms: {
    buyer: string;
    cooperative: string;
    warehouseOperator: string;
    token: string;
    totalAmount: string;
    advance1Bps: number;
    advance2Bps: number;
    claimWindowSecs: string;
    remainderWindowSecs: string;
    deliveryWindowSecs: string;
    contractedQuantity: number;
    gradePriceBps: number[];
  },
): Promise<void> {
  const body = {
    buyer: terms.buyer,
    cooperative: terms.cooperative,
    warehouse_operator: terms.warehouseOperator,
    token: terms.token,
    total_amount: terms.totalAmount,
    advance1_bps: terms.advance1Bps,
    advance2_bps: terms.advance2Bps,
    claim_window_secs: terms.claimWindowSecs,
    remainder_window_secs: terms.remainderWindowSecs,
    delivery_window_secs: terms.deliveryWindowSecs,
    contracted_quantity: terms.contractedQuantity,
    grade_price_bps: terms.gradePriceBps,
  };
  await pool.query(
    `INSERT INTO contract_events
       (contract_id, event_id, ledger, tx_hash, event_index, topic, event_name, decoded_body, raw_topics, raw_data)
     VALUES ($1, $2, 0, $3, 0, $4::jsonb, 'commitment_initialized', $5::jsonb, '{}', '')
     ON CONFLICT (tx_hash, event_index) DO UPDATE SET
       contract_id = EXCLUDED.contract_id,
       decoded_body = EXCLUDED.decoded_body,
       topic = EXCLUDED.topic,
       event_name = EXCLUDED.event_name`,
    [
      contractId,
      `api-init:${contractId}`,
      `api-init:${contractId}`,
      JSON.stringify(["commitment_initialized"]),
      JSON.stringify(body),
    ],
  );
}

export interface ProjectionMismatch {
  field: string;
  projected: unknown;
  live: unknown;
}

export function compareProjectionToLive(projection: CommitmentProjection, live: Commitment): ProjectionMismatch[] {
  const mismatches: ProjectionMismatch[] = [];
  const check = (field: string, projected: unknown, liveValue: unknown) => {
    if (String(projected ?? "") !== String(liveValue ?? "")) {
      mismatches.push({ field, projected, live: liveValue });
    }
  };
  check("buyer_address", projection.buyerAddress, live.buyer);
  check("cooperative_address", projection.cooperativeAddress, live.cooperative);
  check("warehouse_address", projection.warehouseAddress, live.warehouse_operator);
  check("token_address", projection.tokenAddress, live.token);
  check("total_amount", projection.totalAmount, live.total_amount.toString());
  check("advance1_bps", projection.advance1Bps, live.advance1_bps);
  check("advance2_bps", projection.advance2Bps, live.advance2_bps);
  check("claim_window_secs", projection.claimWindowSecs, live.claim_window_secs.toString());
  check("contracted_quantity", projection.contractedQuantity, live.contracted_quantity);
  check("status", projection.status, live.status);
  return mismatches;
}

/** Verification job: compare every projected row against a live chain read. */
export async function verifyCommitmentsAgainstLive(
  readLive: (contractId: string) => Promise<Commitment>,
): Promise<Array<{ contractId: string; mismatches: ProjectionMismatch[] }>> {
  const { rows } = await pool.query<CommitmentRow>(`SELECT * FROM commitments ORDER BY contract_id`);
  const results: Array<{ contractId: string; mismatches: ProjectionMismatch[] }> = [];
  for (const row of rows) {
    const events = await loadContractEvents(row.contract_id);
    const projection = foldCommitment(row.contract_id, events);
    // If no initialize event exists yet, compare using the cached row's terms.
    if (!projectionHasTerms(projection)) {
      projection.buyerAddress = row.buyer_address;
      projection.cooperativeAddress = row.cooperative_address;
      projection.warehouseAddress = row.warehouse_address;
      projection.tokenAddress = row.token_address;
      projection.totalAmount = row.total_amount;
      projection.advance1Bps = row.advance1_bps;
      projection.advance2Bps = row.advance2_bps;
      projection.claimWindowSecs = row.claim_window_secs;
      projection.contractedQuantity = Number(row.contracted_quantity ?? 0);
      projection.status = projection.status ?? row.status;
    }
    const live = await readLive(row.contract_id);
    const mismatches = compareProjectionToLive(projection, live);
    if (mismatches.length > 0) results.push({ contractId: row.contract_id, mismatches });
  }
  return results;
}
