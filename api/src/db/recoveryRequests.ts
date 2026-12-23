import { pool } from "./pool.js";

export type RecoveryStatus = "pending" | "vetoed" | "ready" | "completed" | "expired";

export interface RecoveryGuardian {
  guardianAddress: string;
  phoneNumber: string | null;
}

export interface RecoveryRequest {
  id: string;
  cooperativeAddress: string;
  currentLeadAddress: string;
  replacementLeadAddress: string | null;
  requestedByProfile: string | null;
  requesterPhone: string | null;
  quorum: number;
  timelockUntil: string;
  status: RecoveryStatus;
  vetoReason: string | null;
  finalXdr: string | null;
  txHash: string | null;
  createdAt: string;
  updatedAt: string;
  guardians: RecoveryGuardian[];
  approvals: Array<{ guardianAddress: string; action: "approve" | "veto"; createdAt: string }>;
  approvalCount: number;
  vetoCount: number;
}

interface RawRecoveryRequest {
  id: string;
  cooperative_address: string;
  current_lead_address: string;
  replacement_lead_address: string | null;
  requested_by_profile: string | null;
  requester_phone: string | null;
  quorum: number;
  timelock_until: string | Date;
  status: RecoveryStatus;
  veto_reason: string | null;
  final_xdr: string | null;
  tx_hash: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

function iso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

async function hydrate(row: RawRecoveryRequest): Promise<RecoveryRequest> {
  const [guardians, approvals] = await Promise.all([
    pool.query<{ guardian_address: string; phone_number: string | null }>(
      "SELECT guardian_address, phone_number FROM recovery_guardians WHERE request_id=$1 ORDER BY guardian_address",
      [row.id],
    ),
    pool.query<{ guardian_address: string; action: "approve" | "veto"; created_at: string | Date }>(
      "SELECT guardian_address, action, created_at FROM recovery_approvals WHERE request_id=$1 ORDER BY created_at",
      [row.id],
    ),
  ]);
  const approvalCount = approvals.rows.filter((r) => r.action === "approve").length;
  const vetoCount = approvals.rows.filter((r) => r.action === "veto").length;
  return {
    id: row.id,
    cooperativeAddress: row.cooperative_address,
    currentLeadAddress: row.current_lead_address,
    replacementLeadAddress: row.replacement_lead_address,
    requestedByProfile: row.requested_by_profile,
    requesterPhone: row.requester_phone,
    quorum: row.quorum,
    timelockUntil: iso(row.timelock_until),
    status: row.status,
    vetoReason: row.veto_reason,
    finalXdr: row.final_xdr,
    txHash: row.tx_hash,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    guardians: guardians.rows.map((g) => ({ guardianAddress: g.guardian_address, phoneNumber: g.phone_number })),
    approvals: approvals.rows.map((a) => ({
      guardianAddress: a.guardian_address,
      action: a.action,
      createdAt: iso(a.created_at),
    })),
    approvalCount,
    vetoCount,
  };
}

export async function createRecoveryRequest(opts: {
  cooperativeAddress: string;
  currentLeadAddress: string;
  replacementLeadAddress?: string;
  requestedByProfile?: string;
  requesterPhone?: string;
  guardians: RecoveryGuardian[];
  quorum: number;
  timelockSeconds: number;
  finalXdr?: string;
}): Promise<RecoveryRequest> {
  if (!opts.guardians.length) throw new Error("at least one guardian is required");
  if (!Number.isInteger(opts.quorum) || opts.quorum < 1 || opts.quorum > opts.guardians.length) {
    throw new Error("quorum must be between 1 and the number of guardians");
  }
  if (!Number.isFinite(opts.timelockSeconds) || opts.timelockSeconds < 0) {
    throw new Error("timelockSeconds must be zero or greater");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query<RawRecoveryRequest>(
      `INSERT INTO recovery_requests
       (cooperative_address,current_lead_address,replacement_lead_address,requested_by_profile,
        requester_phone,quorum,timelock_until,final_xdr)
       VALUES ($1,$2,$3,$4,$5,$6,now() + ($7::bigint * interval '1 second'),$8)
       RETURNING *`,
      [
        opts.cooperativeAddress,
        opts.currentLeadAddress,
        opts.replacementLeadAddress ?? null,
        opts.requestedByProfile ?? null,
        opts.requesterPhone ?? null,
        opts.quorum,
        opts.timelockSeconds,
        opts.finalXdr ?? null,
      ],
    );
    const row = inserted.rows[0];
    if (!row) throw new Error("insert recovery request returned no row");
    for (const guardian of opts.guardians) {
      await client.query(
        "INSERT INTO recovery_guardians(request_id,guardian_address,phone_number) VALUES ($1,$2,$3)",
        [row.id, guardian.guardianAddress, guardian.phoneNumber],
      );
    }
    await client.query("COMMIT");
    return hydrate(row);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function getRecoveryRequest(id: string): Promise<RecoveryRequest | null> {
  const { rows } = await pool.query<RawRecoveryRequest>("SELECT * FROM recovery_requests WHERE id=$1", [id]);
  return rows[0] ? hydrate(rows[0]) : null;
}

export async function recordRecoveryDecision(opts: {
  id: string;
  guardianAddress: string;
  action: "approve" | "veto";
  profileId?: string;
}): Promise<{ outcome: "not_found" | "duplicate" | "vetoed" | "approved"; request: RecoveryRequest }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<RawRecoveryRequest>(
      "SELECT * FROM recovery_requests WHERE id=$1 FOR UPDATE",
      [opts.id],
    );
    const row = rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      throw Object.assign(new Error("recovery request not found"), { outcome: "not_found" });
    }
    if (row.status === "vetoed" || row.status === "ready" || row.status === "completed" || row.status === "expired") {
      await client.query("ROLLBACK");
      return { outcome: "duplicate", request: await hydrate(row) };
    }
    const guardian = await client.query(
      "SELECT 1 FROM recovery_guardians WHERE request_id=$1 AND guardian_address=$2",
      [opts.id, opts.guardianAddress],
    );
    if (guardian.rowCount === 0) {
      await client.query("ROLLBACK");
      throw Object.assign(new Error("guardian is not in this recovery set"), { statusCode: 403 });
    }
    const inserted = await client.query(
      `INSERT INTO recovery_approvals(request_id,guardian_address,action,profile_id)
       VALUES ($1,$2,$3,$4) ON CONFLICT(request_id,guardian_address) DO NOTHING RETURNING id`,
      [opts.id, opts.guardianAddress, opts.action, opts.profileId ?? null],
    );
    if (inserted.rowCount === 0) {
      await client.query("ROLLBACK");
      return { outcome: "duplicate", request: await hydrate(row) };
    }
    let status: RecoveryStatus = row.status;
    if (opts.action === "veto") status = "vetoed";
    else {
      const count = await client.query<{ n: string }>(
        "SELECT count(*)::text n FROM recovery_approvals WHERE request_id=$1 AND action='approve'",
        [opts.id],
      );
      if (Number(count.rows[0]?.n ?? 0) >= row.quorum) status = new Date(row.timelock_until).getTime() <= Date.now() ? "ready" : "pending";
    }
    await client.query("UPDATE recovery_requests SET status=$2, veto_reason=$3, updated_at=now() WHERE id=$1", [
      opts.id,
      status,
      opts.action === "veto" ? "Vetoed by guardian" : null,
    ]);
    await client.query("COMMIT");
    const request = await getRecoveryRequest(opts.id);
    if (!request) throw new Error("recovery request disappeared after update");
    return { outcome: opts.action === "veto" ? "vetoed" : "approved", request };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function approveRecoveryRequest(id: string, guardianAddress: string, profileId?: string) {
  return recordRecoveryDecision({ id, guardianAddress, action: "approve", profileId });
}

export async function vetoRecoveryRequest(id: string, guardianAddress: string, profileId?: string, reason?: string) {
  const result = await recordRecoveryDecision({ id, guardianAddress, action: "veto", profileId });
  if (reason && result.request.status === "vetoed") {
    await pool.query("UPDATE recovery_requests SET veto_reason=$2 WHERE id=$1", [id, reason]);
  }
  return getRecoveryRequest(id) ?? result.request;
}

export async function listDueRecoveryRequests(now = new Date()): Promise<RecoveryRequest[]> {
  const { rows } = await pool.query<RawRecoveryRequest>(
    `SELECT r.* FROM recovery_requests r
     WHERE r.status='pending' AND r.timelock_until <= $1
       AND (SELECT count(*) FROM recovery_approvals a WHERE a.request_id=r.id AND a.action='approve') >= r.quorum
     ORDER BY r.timelock_until`,
    [now],
  );
  return Promise.all(rows.map(hydrate));
}

export async function markRecoveryCompleted(id: string, txHash: string): Promise<RecoveryRequest | null> {
  await pool.query("UPDATE recovery_requests SET status='completed',tx_hash=$2,updated_at=now() WHERE id=$1", [id, txHash]);
  return getRecoveryRequest(id);
}

export async function expireRecoveryRequests(now = new Date()): Promise<number> {
  const result = await pool.query(
    `UPDATE recovery_requests SET status='expired',updated_at=now()
     WHERE status='pending' AND timelock_until < $1
       AND (SELECT count(*) FROM recovery_approvals a WHERE a.request_id=recovery_requests.id AND a.action='approve') < quorum`,
    [now],
  );
  return result.rowCount ?? 0;
}
