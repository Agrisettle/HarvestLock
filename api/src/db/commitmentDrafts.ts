import { pool } from "./pool.js";

/** Field names the wizard may save. Anything else is rejected, so the table cannot be used as free storage. */
export const DRAFT_FIELDS = [
  "step",
  "template",
  "cooperative",
  "warehouseOperator",
  "token",
  "totalAmount",
  "advance1Percent",
  "advance2Percent",
  "claimWindowDays",
  "remainderWindowDays",
  "deliveryWindowDays",
  "contractedQuantity",
  "gradePriceBps",
  "fxConversionEnabled",
  "oracleContract",
  "priceAsset",
  "oracleMaxAgeSecs",
  "denominatedAmount",
] as const;

export const MAX_DRAFTS_PER_OWNER = 20;
const MAX_VALUE_LENGTH = 500;

export class DraftValidationError extends Error {}

export function sanitizeDraft(input: unknown): Record<string, string | number | boolean> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new DraftValidationError("draft must be an object");
  }
  const allowed = new Set<string>(DRAFT_FIELDS);
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(input)) {
    if (!allowed.has(k)) throw new DraftValidationError(`unknown draft field: ${k}`);
    if (typeof v === "string") {
      if (v.length > MAX_VALUE_LENGTH) throw new DraftValidationError(`draft field too long: ${k}`);
      out[k] = v;
    } else if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    else if (typeof v === "boolean") out[k] = v;
    else throw new DraftValidationError(`draft field has an unsupported type: ${k}`);
  }
  return out;
}

export async function createDraft(owner: string, data: Record<string, unknown>): Promise<string> {
  const { rows: c } = await pool.query<{ n: string }>("SELECT count(*) AS n FROM commitment_drafts WHERE owner = $1", [owner]);
  if (Number(c[0]?.n ?? 0) >= MAX_DRAFTS_PER_OWNER) {
    throw new DraftValidationError(`at most ${MAX_DRAFTS_PER_OWNER} drafts per account; delete one first`);
  }
  const { rows } = await pool.query<{ id: string }>(
    "INSERT INTO commitment_drafts (owner, data) VALUES ($1, $2) RETURNING id",
    [owner, JSON.stringify(data)],
  );
  return rows[0]!.id;
}

export async function getDraft(id: string): Promise<{ owner: string; data: Record<string, unknown>; updatedAt: string } | null> {
  const { rows } = await pool.query<{ owner: string; data: Record<string, unknown>; updated_at: string }>(
    "SELECT owner, data, updated_at FROM commitment_drafts WHERE id = $1",
    [id],
  );
  return rows[0] ? { owner: rows[0].owner, data: rows[0].data, updatedAt: rows[0].updated_at } : null;
}

export async function updateDraft(id: string, data: Record<string, unknown>): Promise<boolean> {
  const { rowCount } = await pool.query("UPDATE commitment_drafts SET data = $2, updated_at = now() WHERE id = $1", [id, JSON.stringify(data)]);
  return (rowCount ?? 0) > 0;
}

export async function deleteDraft(id: string): Promise<boolean> {
  const { rowCount } = await pool.query("DELETE FROM commitment_drafts WHERE id = $1", [id]);
  return (rowCount ?? 0) > 0;
}
