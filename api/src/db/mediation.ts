import { pool } from "./pool.js";
import type { OfferType } from "../mediation.js";

export interface MediationEntry {
  id: string;
  contract_id: string;
  dispute_deadline: string;
  kind: "message" | "offer" | "system";
  author_address: string | null;
  body: string;
  offer_type: OfferType | null;
  cooperative_bps: number | null;
  status: "open" | "accepted" | "withdrawn" | "superseded" | null;
  accepted_by: string | null;
  proposal_id: string | null;
  offer_id: string | null;
  signed_message: string | null;
  signature: string | null;
  created_at: Date;
}

/** System entry bodies are keys, translated by each client (`mediation.system.*`), not English text. */
export type SystemEvent = "offer_accepted" | "offer_withdrawn" | "offer_superseded";

export async function listThread(contractId: string, disputeDeadline: string): Promise<MediationEntry[]> {
  const { rows } = await pool.query<MediationEntry>(
    `SELECT * FROM mediation_entries WHERE contract_id = $1 AND dispute_deadline = $2 ORDER BY created_at, id`,
    [contractId, disputeDeadline],
  );
  return rows;
}

export async function getEntry(id: string): Promise<MediationEntry | null> {
  const { rows } = await pool.query<MediationEntry>(`SELECT * FROM mediation_entries WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

/** True when this exact signature was already used: a replayed request. */
export async function signatureUsed(signature: string): Promise<boolean> {
  const { rows } = await pool.query(`SELECT 1 FROM mediation_entries WHERE signature = $1`, [signature]);
  return rows.length > 0;
}

export async function insertEntry(e: {
  contractId: string;
  disputeDeadline: string;
  kind: "message" | "offer";
  authorAddress: string;
  body: string;
  offerType?: OfferType;
  cooperativeBps?: number | null;
  signedMessage: string;
  signature: string;
}): Promise<MediationEntry> {
  const { rows } = await pool.query<MediationEntry>(
    `INSERT INTO mediation_entries
       (contract_id, dispute_deadline, kind, author_address, body, offer_type, cooperative_bps, status, signed_message, signature)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING *`,
    [
      e.contractId,
      e.disputeDeadline,
      e.kind,
      e.authorAddress,
      e.body,
      e.kind === "offer" ? e.offerType : null,
      e.kind === "offer" ? (e.cooperativeBps ?? null) : null,
      e.kind === "offer" ? "open" : null,
      e.signedMessage,
      e.signature,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("insert of mediation entry returned no row");
  return row;
}

/**
 * Moves an open offer to accepted or withdrawn in one transaction, with the
 * matching system entries. Accepting also supersedes every other open offer
 * in the same thread. Returns null when the offer was no longer open (a
 * concurrent accept/withdraw won), so the caller can answer 409.
 */
export async function closeOffer(opts: {
  offerId: string;
  outcome: "accepted" | "withdrawn";
  actor: string;
  proposalId?: string;
  signedMessage: string;
  signature: string;
}): Promise<MediationEntry | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<MediationEntry>(
      `UPDATE mediation_entries
         SET status = $2, accepted_by = $3, proposal_id = $4
       WHERE id = $1 AND kind = 'offer' AND status = 'open'
       RETURNING *`,
      [opts.offerId, opts.outcome, opts.outcome === "accepted" ? opts.actor : null, opts.proposalId ?? null],
    );
    const offer = rows[0];
    if (!offer) {
      await client.query("ROLLBACK");
      return null;
    }
    const event: SystemEvent = opts.outcome === "accepted" ? "offer_accepted" : "offer_withdrawn";
    await client.query(
      `INSERT INTO mediation_entries (contract_id, dispute_deadline, kind, author_address, body, offer_id, signed_message, signature)
       VALUES ($1, $2, 'system', $3, $4, $5, $6, $7)`,
      [offer.contract_id, offer.dispute_deadline, opts.actor, event, offer.id, opts.signedMessage, opts.signature],
    );
    if (opts.outcome === "accepted") {
      const superseded = await client.query<{ id: string }>(
        `UPDATE mediation_entries SET status = 'superseded'
         WHERE contract_id = $1 AND dispute_deadline = $2 AND kind = 'offer' AND status = 'open'
         RETURNING id`,
        [offer.contract_id, offer.dispute_deadline],
      );
      for (const { id } of superseded.rows) {
        await client.query(
          `INSERT INTO mediation_entries (contract_id, dispute_deadline, kind, body, offer_id)
           VALUES ($1, $2, 'system', 'offer_superseded', $3)`,
          [offer.contract_id, offer.dispute_deadline, id],
        );
      }
    }
    await client.query("COMMIT");
    return offer;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/** Links an accepted offer to the multi-party proposal its acceptance staged. */
export async function setOfferProposal(offerId: string, proposalId: string): Promise<MediationEntry> {
  const { rows } = await pool.query<MediationEntry>(
    `UPDATE mediation_entries SET proposal_id = $2 WHERE id = $1 AND kind = 'offer' RETURNING *`,
    [offerId, proposalId],
  );
  const row = rows[0];
  if (!row) throw new Error(`mediation offer ${offerId} vanished while linking its proposal`);
  return row;
}
