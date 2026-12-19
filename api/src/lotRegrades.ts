import { StrKey } from "@stellar/stellar-sdk";
import { pool } from "./db/pool.js";
import { BadRequestError } from "./errors.js";

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BadRequestError(`${field} is required`);
  }
  return value.trim();
}

function requireAddress(value: unknown, field: string): string {
  if (typeof value !== "string" || !StrKey.isValidEd25519PublicKey(value)) {
    throw new BadRequestError(`${field} must be a valid Stellar public key`);
  }
  return value;
}

export interface LotRegradeRow {
  id: string;
  lot_id: string;
  contract_id: string;
  previous_grade: string;
  new_grade: string;
  reason: string;
  evidence_url: string;
  assessed_by: string;
  buyer_address: string;
  cooperative_address: string;
  created_at: string;
}

export interface LotRegradeNotification {
  id: string;
  regrade_id: string;
  recipient_address: string;
  recipient_role: "buyer" | "cooperative";
  lot_id: string;
  contract_id: string;
  previous_grade: string;
  new_grade: string;
  created_at: string;
}

export async function regradeLot(
  input: {
    lotId: string;
    contractId: string;
    previousGrade: string;
    newGrade: string;
    reason: string;
    evidenceUrl: string;
    assessedBy: string;
    buyerAddress: string;
    cooperativeAddress: string;
  },
  onNotify?: (notification: LotRegradeNotification) => void | Promise<void>,
): Promise<{ regrade: LotRegradeRow; notifications: LotRegradeNotification[] }> {
  const lotId = requireNonEmpty(input.lotId, "lotId");
  const contractId = requireNonEmpty(input.contractId, "contractId");
  const previousGrade = requireNonEmpty(input.previousGrade, "previousGrade");
  const newGrade = requireNonEmpty(input.newGrade, "newGrade");
  const reason = requireNonEmpty(input.reason, "reason");
  const evidenceUrl = requireNonEmpty(input.evidenceUrl, "evidenceUrl");
  const assessedBy = requireAddress(input.assessedBy, "assessedBy");
  const buyerAddress = requireAddress(input.buyerAddress, "buyerAddress");
  const cooperativeAddress = requireAddress(input.cooperativeAddress, "cooperativeAddress");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const ins = await client.query<LotRegradeRow & { created_at: Date }>(
      `INSERT INTO lot_regrades (
         lot_id, contract_id, previous_grade, new_grade, reason,
         evidence_url, assessed_by, buyer_address, cooperative_address
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, lot_id, contract_id, previous_grade, new_grade, reason,
                 evidence_url, assessed_by, buyer_address, cooperative_address, created_at`,
      [lotId, contractId, previousGrade, newGrade, reason, evidenceUrl, assessedBy, buyerAddress, cooperativeAddress],
    );
    const regrade: LotRegradeRow = {
      ...ins.rows[0]!,
      created_at: new Date(ins.rows[0]!.created_at).toISOString(),
    };

    const recipients: Array<{ address: string; role: "buyer" | "cooperative" }> = [
      { address: buyerAddress, role: "buyer" },
      { address: cooperativeAddress, role: "cooperative" },
    ];

    const notifications: LotRegradeNotification[] = [];
    for (const r of recipients) {
      const nRes = await client.query<LotRegradeNotification & { created_at: Date }>(
        `INSERT INTO lot_regrade_notifications (
           regrade_id, recipient_address, recipient_role, lot_id, contract_id, previous_grade, new_grade
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, regrade_id, recipient_address, recipient_role, lot_id, contract_id, previous_grade, new_grade, created_at`,
        [regrade.id, r.address, r.role, lotId, contractId, previousGrade, newGrade],
      );
      notifications.push({
        ...nRes.rows[0]!,
        created_at: new Date(nRes.rows[0]!.created_at).toISOString(),
      });
    }

    await client.query("COMMIT");

    if (onNotify) {
      for (const n of notifications) {
        await onNotify(n);
      }
    }

    return { regrade, notifications };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function getLotRegradeHistory(lotId: string): Promise<LotRegradeRow[]> {
  const id = requireNonEmpty(lotId, "lotId");
  const { rows } = await pool.query<LotRegradeRow & { created_at: Date }>(
    `SELECT id, lot_id, contract_id, previous_grade, new_grade, reason,
            evidence_url, assessed_by, buyer_address, cooperative_address, created_at
     FROM lot_regrades
     WHERE lot_id = $1
     ORDER BY created_at ASC, id ASC`,
    [id],
  );
  return rows.map((r) => ({ ...r, created_at: new Date(r.created_at).toISOString() }));
}

export async function getRegradeNotifications(address: string): Promise<LotRegradeNotification[]> {
  const addr = requireAddress(address, "address");
  const { rows } = await pool.query<LotRegradeNotification & { created_at: Date }>(
    `SELECT id, regrade_id, recipient_address, recipient_role, lot_id, contract_id,
            previous_grade, new_grade, created_at
     FROM lot_regrade_notifications
     WHERE recipient_address = $1
     ORDER BY created_at DESC`,
    [addr],
  );
  return rows.map((r) => ({ ...r, created_at: new Date(r.created_at).toISOString() }));
}
