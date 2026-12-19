import { pool } from "./pool.js";
import type { EvidenceKind } from "../evidence.js";

export interface EvidenceRow {
  id: string;
  contract_id: string;
  dispute_deadline: string;
  submitter_address: string;
  submitter_role: "buyer" | "cooperative" | "warehouse_operator";
  kind: EvidenceKind;
  note: string | null;
  reading_label: string | null;
  reading_value: string | null;
  reading_unit: string | null;
  file_sha256: string | null;
  file_name: string | null;
  media_type: string | null;
  file_size_bytes: number | null;
  content_sha256: string;
  supersedes_id: string | null;
  superseded_by: string | null;
  signed_message: string;
  signature: string;
  exif_stripped: boolean;
  created_at: Date;
}

const SELECT = `
  SELECT e.*, COALESCE(e.file_size_bytes, f.size_bytes) AS file_size_bytes, n.id AS superseded_by
  FROM dispute_evidence e
  LEFT JOIN evidence_files f ON f.sha256 = e.file_sha256
  LEFT JOIN dispute_evidence n ON n.supersedes_id = e.id`;

export async function listEvidence(contractId: string): Promise<EvidenceRow[]> {
  const { rows } = await pool.query<EvidenceRow>(`${SELECT} WHERE e.contract_id = $1 ORDER BY e.created_at, e.id`, [contractId]);
  return rows;
}

export async function getEvidence(id: string): Promise<EvidenceRow | null> {
  const { rows } = await pool.query<EvidenceRow>(`${SELECT} WHERE e.id = $1`, [id]);
  return rows[0] ?? null;
}

export async function getEvidenceFile(sha256: string): Promise<Buffer | null> {
  const { rows } = await pool.query<{ content: Buffer }>(`SELECT content FROM evidence_files WHERE sha256 = $1`, [sha256]);
  return rows[0]?.content ?? null;
}

export async function evidenceSignatureUsed(signature: string): Promise<boolean> {
  const { rows } = await pool.query(`SELECT 1 FROM dispute_evidence WHERE signature = $1`, [signature]);
  return rows.length > 0;
}

export type InsertResult = { ok: true; row: EvidenceRow } | { ok: false; reason: "already_superseded" | "replayed" };

/**
 * Stores the file (once per hash) and the entry in one transaction. A
 * unique violation means a concurrent request got there first: either the
 * same signature (a replay) or a second correction of the same entry.
 */
export async function insertEvidence(e: {
  contractId: string;
  disputeDeadline: string;
  submitter: string;
  role: EvidenceRow["submitter_role"];
  kind: EvidenceKind;
  note: string | null;
  readingLabel: string | null;
  readingValue: string | null;
  readingUnit: string | null;
  file: { sha256: string; name: string; mediaType: string; bytes: Buffer } | null;
  contentSha256: string;
  supersedes: string | null;
  signedMessage: string;
  signature: string;
  exifStripped?: boolean;
  persistFileBytes?: boolean;
}): Promise<InsertResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (e.file && e.persistFileBytes !== false) {
      await client.query(
        `INSERT INTO evidence_files (sha256, content, size_bytes) VALUES ($1, $2, $3) ON CONFLICT (sha256) DO NOTHING`,
        [e.file.sha256, e.file.bytes, e.file.bytes.length],
      );
    }
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO dispute_evidence
         (contract_id, dispute_deadline, submitter_address, submitter_role, kind, note,
          reading_label, reading_value, reading_unit, file_sha256, file_name, media_type,
          content_sha256, supersedes_id, signed_message, signature, exif_stripped, file_size_bytes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       RETURNING id`,
      [
        e.contractId,
        e.disputeDeadline,
        e.submitter,
        e.role,
        e.kind,
        e.note,
        e.readingLabel,
        e.readingValue,
        e.readingUnit,
        e.file?.sha256 ?? null,
        e.file?.name ?? null,
        e.file?.mediaType ?? null,
        e.contentSha256,
        e.supersedes,
        e.signedMessage,
        e.signature,
        e.exifStripped === true,
        e.file?.bytes.length ?? null,
      ],
    );
    await client.query("COMMIT");
    return { ok: true, row: (await getEvidence(rows[0]!.id))! };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    const pg = err as { code?: string; constraint?: string };
    if (pg.code === "23505" && pg.constraint === "dispute_evidence_supersedes_uidx") return { ok: false, reason: "already_superseded" };
    if (pg.code === "23505") return { ok: false, reason: "replayed" };
    throw err;
  } finally {
    client.release();
  }
}

/** One thing that happened to a commitment, from any source, for the shared timeline. */
export interface TimelineSourceRows {
  chain: { id: string; event_key: string; occurrence: number; created_at: Date }[];
  regrades: {
    id: string;
    lot_id: string;
    previous_grade: string;
    new_grade: string;
    reason: string;
    evidence_url: string;
    assessed_by: string;
    created_at: Date;
  }[];
  bookings: {
    id: string;
    warehouse_id: string;
    day: Date | string;
    slot_time: string;
    quantity_kg: number;
    status: string;
    cooperative_address: string;
    created_at: Date;
  }[];
  mediation: {
    id: string;
    kind: string;
    author_address: string | null;
    body: string;
    offer_type: string | null;
    cooperative_bps: number | null;
    status: string | null;
    created_at: Date;
  }[];
}

export async function timelineSources(contractId: string): Promise<TimelineSourceRows> {
  const [chain, regrades, bookings, mediation] = await Promise.all([
    pool.query(`SELECT id, event_key, occurrence, created_at FROM sms_events WHERE contract_id = $1`, [contractId]),
    pool.query(
      `SELECT id, lot_id, previous_grade, new_grade, reason, evidence_url, assessed_by, created_at
       FROM lot_regrades WHERE contract_id = $1`,
      [contractId],
    ),
    pool.query(
      `SELECT id, warehouse_id, day, slot_time, quantity_kg, status, cooperative_address, created_at
       FROM warehouse_bookings WHERE contract_id = $1`,
      [contractId],
    ),
    pool.query(
      `SELECT id, kind, author_address, body, offer_type, cooperative_bps, status, created_at
       FROM mediation_entries WHERE contract_id = $1`,
      [contractId],
    ),
  ]);
  return {
    chain: chain.rows,
    regrades: regrades.rows,
    bookings: bookings.rows,
    mediation: mediation.rows,
  };
}
