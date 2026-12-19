import { pool } from "./pool.js";
import type { RulingMethod, RulingOutcome } from "../arbiter.js";

export interface DeclarationRow {
  id: string;
  contract_id: string;
  dispute_deadline: string;
  arbiter_address: string;
  has_conflict: boolean;
  statement: string;
  signed_message: string;
  signature: string;
  created_at: Date;
}

export interface RulingRow {
  id: string;
  contract_id: string;
  dispute_deadline: string;
  arbiter_address: string;
  declaration_id: string;
  method: RulingMethod;
  outcome: RulingOutcome;
  cooperative_bps: number;
  ruling_text: string;
  text_sha256: string;
  signed_message: string;
  signature: string;
  created_at: Date;
  tx_hash: string | null;
  executed_at: Date | null;
}

/**
 * Commitments the cache shows as Disputed: the candidates for an arbiter's
 * queue. The cache trails the chain by up to one refresh (it's refreshed
 * after every submit through this API), so the queue does too.
 */
export async function disputedContractIds(limit = 500): Promise<string[]> {
  const { rows } = await pool.query<{ contract_id: string }>(
    `SELECT contract_id FROM commitments WHERE status = 'Disputed' ORDER BY updated_at DESC, id LIMIT $1`,
    [limit],
  );
  return rows.map((r) => r.contract_id);
}

/**
 * When the API last saw a dispute on this contract end, or null. A
 * declaration counts for the current dispute only if it was made after
 * this, so a declaration for an earlier dispute never carries over.
 */
export async function lastDisputeEndedAt(contractId: string): Promise<Date | null> {
  const { rows } = await pool.query<{ at: Date | null }>(
    `SELECT max(created_at) AS at FROM sms_events WHERE contract_id = $1 AND event_key IN ('dispute_resolved', 'settlement_complete')`,
    [contractId],
  );
  return rows[0]?.at ?? null;
}

export async function insertDeclaration(d: Omit<DeclarationRow, "id" | "created_at">): Promise<DeclarationRow> {
  const { rows } = await pool.query<DeclarationRow>(
    `INSERT INTO arbiter_declarations (contract_id, dispute_deadline, arbiter_address, has_conflict, statement, signed_message, signature)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [d.contract_id, d.dispute_deadline, d.arbiter_address, d.has_conflict, d.statement, d.signed_message, d.signature],
  );
  return rows[0]!;
}

/** The arbiter's latest declaration for the current dispute (made after `since`), or null. */
export async function currentDeclaration(contractId: string, arbiter: string, since: Date | null): Promise<DeclarationRow | null> {
  const { rows } = await pool.query<DeclarationRow>(
    `SELECT * FROM arbiter_declarations
     WHERE contract_id = $1 AND arbiter_address = $2 AND ($3::timestamptz IS NULL OR created_at > $3)
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [contractId, arbiter, since],
  );
  return rows[0] ?? null;
}

export async function insertRuling(r: Omit<RulingRow, "id" | "created_at" | "tx_hash" | "executed_at">): Promise<RulingRow> {
  const { rows } = await pool.query<RulingRow>(
    `INSERT INTO arbiter_rulings
       (contract_id, dispute_deadline, arbiter_address, declaration_id, method, outcome, cooperative_bps, ruling_text, text_sha256, signed_message, signature)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
    [
      r.contract_id,
      r.dispute_deadline,
      r.arbiter_address,
      r.declaration_id,
      r.method,
      r.outcome,
      r.cooperative_bps,
      r.ruling_text,
      r.text_sha256,
      r.signed_message,
      r.signature,
    ],
  );
  return rows[0]!;
}

export async function getRuling(id: string): Promise<RulingRow | null> {
  const { rows } = await pool.query<RulingRow>(`SELECT * FROM arbiter_rulings WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

/** Records the transaction that carried a ruling. False if it already had one. */
export async function markExecuted(id: string, txHash: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE arbiter_rulings SET tx_hash = $2, executed_at = now() WHERE id = $1 AND tx_hash IS NULL`,
    [id, txHash],
  );
  return rowCount === 1;
}

export async function rulingByTxHash(txHash: string): Promise<RulingRow | null> {
  const { rows } = await pool.query<RulingRow>(`SELECT * FROM arbiter_rulings WHERE tx_hash = $1`, [txHash]);
  return rows[0] ?? null;
}

/** Every ruling this arbiter wrote on this contract, newest first (the console's view). */
export async function arbiterRulings(contractId: string, arbiter: string): Promise<RulingRow[]> {
  const { rows } = await pool.query<RulingRow>(
    `SELECT * FROM arbiter_rulings WHERE contract_id = $1 AND arbiter_address = $2 ORDER BY created_at DESC, id DESC`,
    [contractId, arbiter],
  );
  return rows;
}

/** Executed rulings with the declaration each was made under: the public record. */
export async function executedRulings(contractId: string): Promise<(RulingRow & { declaration: DeclarationRow })[]> {
  const { rows } = await pool.query<RulingRow & { declaration: DeclarationRow }>(
    `SELECT r.*, to_jsonb(d) AS declaration
     FROM arbiter_rulings r JOIN arbiter_declarations d ON d.id = r.declaration_id
     WHERE r.contract_id = $1 AND r.tx_hash IS NOT NULL
     ORDER BY r.executed_at, r.id`,
    [contractId],
  );
  return rows;
}
