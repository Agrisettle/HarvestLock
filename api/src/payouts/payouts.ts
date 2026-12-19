import { randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "../db/pool.js";
import { BadRequestError, HttpError, NotFoundError } from "../errors.js";
import { normalizeNigerianPhone, type SmsProvider } from "../sms/provider.js";
import { payoutIdempotencyKey } from "../sdp/client.js";
import type { Commitment } from "../stellar/client.js";
import type { PayoutAdapter } from "./sdp.js";

export type PayoutStatus = "pending" | "paid" | "failed" | "unclaimed" | "reissued" | "returned" | "paid_cash";
export type Tranche = "advance1" | "advance2" | "remainder";

/** paid, returned and paid_cash are terminal. */
export const TRANSITIONS: Record<PayoutStatus, readonly PayoutStatus[]> = {
  pending: ["paid", "failed", "unclaimed", "returned", "paid_cash"],
  failed: ["pending", "reissued", "returned", "paid_cash"],
  unclaimed: ["paid", "failed", "reissued", "returned", "paid_cash"],
  reissued: ["paid", "failed", "unclaimed", "reissued", "returned", "paid_cash"],
  paid: [],
  returned: [],
  paid_cash: [],
};

const HOUR = 3_600_000;
/** Delay before retry 1, 2 and 3. After that the payout waits for the lead. */
export const RETRY_DELAYS_MS = [HOUR, 6 * HOUR, 24 * HOUR];
const DAY = 24 * HOUR;
const REMIND_EVERY_MS = 2 * DAY;
const REMINDER_TEXT = "HarvestLock: a payment is waiting for you. Claim it on your phone or ask your cooperative lead.";

export interface Payout {
  id: string;
  contract_id: string;
  member_id: string;
  member_hash: string;
  tranche: Tranche;
  amount: string;
  status: PayoutStatus;
  attempts: number;
  external_id: string | null;
  last_error: string | null;
  next_retry_at: Date | null;
  reminded_at: Date | null;
  escalated_at: Date | null;
  created_at: Date;
  updated_at: Date;
  phone: string | null;
  batch_id: string | null;
  batch_status: string | null;
  provider_tx_hash: string | null;
}

const SELECT = `SELECT p.*, p.amount::text AS amount, coalesce(m.payout_phone, m.phone_number) AS phone,
    m.member_hash, b.status AS batch_status
  FROM payouts p
  JOIN allocation_members m ON m.id = p.member_id
  LEFT JOIN payout_batches b ON b.id = p.batch_id`;

export async function listPayouts(contractId?: string): Promise<Payout[]> {
  const where = contractId ? "p.contract_id = $1" : "p.status NOT IN ('paid','returned','paid_cash')";
  const sql = `${SELECT} WHERE ${where} ORDER BY p.created_at, p.id`;
  return (await pool.query<Payout>(sql, contractId ? [contractId] : [])).rows;
}

export async function getPayout(id: string): Promise<Payout> {
  const row = (await pool.query<Payout>(`${SELECT} WHERE p.id = $1`, [id])).rows[0];
  if (!row) throw new NotFoundError(`no payout ${id}`);
  return row;
}

async function inTransaction<T>(fn: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  } finally {
    db.release();
  }
}

function assertCanBecome(from: PayoutStatus, to: PayoutStatus) {
  if (!TRANSITIONS[from].includes(to)) throw new HttpError(409, `a ${from} payout cannot become ${to}`);
}

/** The only way a status changes. Locks the row, checks the move is legal and records it. */
export async function transition(
  id: string,
  to: PayoutStatus,
  actor: string,
  reason: string | null = null,
  set: { externalId?: null; attempts?: number; nextRetryAt?: Date | null; lastError?: string | null } = {},
): Promise<void> {
  await inTransaction(async (db) => {
    const row = (await db.query<{ status: PayoutStatus }>("SELECT status FROM payouts WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!row) throw new NotFoundError(`no payout ${id}`);
    assertCanBecome(row.status, to);
    const columns: Record<string, unknown> = { status: to };
    if (set.externalId !== undefined) columns.external_id = set.externalId;
    if (set.attempts !== undefined) columns.attempts = set.attempts;
    if (set.nextRetryAt !== undefined) columns.next_retry_at = set.nextRetryAt;
    if (set.lastError !== undefined) columns.last_error = set.lastError;
    const assignments = Object.keys(columns).map((k, i) => `${k} = $${i + 2}`).join(", ");
    await db.query(`UPDATE payouts SET ${assignments}, updated_at = now() WHERE id = $1`, [id, ...Object.values(columns)]);
    await db.query(
      "INSERT INTO payout_transitions (payout_id, from_status, to_status, actor, reason) VALUES ($1,$2,$3,$4,$5)",
      [id, row.status, to, actor, reason],
    );
  });
}

export function share(total: bigint, shareBps: number): bigint {
  return (total * BigInt(shareBps)) / 10_000n;
}

/**
 * Largest-remainder split (issue #518). With shares summing to 10000 bps, the
 * result sums to `total` exactly: every member gets the floor of their share
 * first, then one unit each in descending fractional-remainder order (ties by
 * member id). If shares sum to less than 10000 bps, the unallocated part is
 * left to the cooperative, never silently handed to members.
 */
export function splitLargestRemainder(
  total: bigint,
  members: { id: string; shareBps: number }[],
): Map<string, bigint> {
  const out = new Map<string, bigint>();
  const fractions: { id: string; remainder: bigint }[] = [];
  let allocated = 0n;
  let totalBps = 0;
  for (const m of members) {
    totalBps += m.shareBps;
    const numerator = total * BigInt(m.shareBps);
    const amount = numerator / 10_000n;
    out.set(m.id, amount);
    allocated += amount;
    fractions.push({ id: m.id, remainder: numerator % 10_000n });
  }
  if (totalBps !== 10_000) return out;
  fractions.sort((a, b) => (a.remainder === b.remainder ? a.id.localeCompare(b.id) : a.remainder > b.remainder ? -1 : 1));
  let leftover = total - allocated;
  while (leftover > 0n) {
    let gave = false;
    for (const f of fractions) {
      if (leftover <= 0n) break;
      if (f.remainder === 0n && fractions.some((x) => x.remainder > 0n)) continue;
      out.set(f.id, (out.get(f.id) ?? 0n) + 1n);
      leftover -= 1n;
      gave = true;
    }
    if (!gave) break;
  }
  return out;
}

const CLAIM_INVITE_DAYS = () => {
  const days = Number(process.env.CLAIM_INVITE_TTL_DAYS ?? 30);
  return Number.isFinite(days) && days > 0 ? days : 30;
};

async function createInvite(db: PoolClient, payoutId: string, now = new Date()): Promise<string> {
  const token = randomBytes(24).toString("hex");
  const expiresAt = new Date(now.getTime() + CLAIM_INVITE_DAYS() * 86_400_000);
  await db.query("INSERT INTO payout_invites (token, payout_id, expires_at) VALUES ($1,$2,$3)", [
    token,
    payoutId,
    expiresAt,
  ]);
  return token;
}

/** One payout per member of a released tranche. Repeating the call creates nothing new. */
export async function createPayouts(contractId: string, tranche: Tranche, total: bigint, actor: string): Promise<number> {
  return inTransaction(async (db) => {
    const members = (
      await db.query<{ id: string; share_bps: number }>(
        "SELECT id, share_bps FROM allocation_members WHERE contract_id = $1 AND erased_at IS NULL",
        [contractId],
      )
    ).rows;
    let created = 0;
    for (const m of members) {
      const amount = share(total, m.share_bps);
      if (amount <= 0n) continue;
      const row = (
        await db.query<{ id: string }>(
          `INSERT INTO payouts (contract_id, member_id, tranche, amount) VALUES ($1,$2,$3,$4)
           ON CONFLICT DO NOTHING RETURNING id`,
          [contractId, m.id, tranche, amount.toString()],
        )
      ).rows[0];
      if (!row) continue;
      await db.query("INSERT INTO payout_transitions (payout_id, to_status, actor) VALUES ($1, 'pending', $2)", [row.id, actor]);
      await createInvite(db, row.id);
      created += 1;
    }
    return created;
  });
}

export interface SettlementBatchResult {
  batchId: string;
  created: boolean;
  createdPayouts: number;
  total: string;
}

/** The amount settle() pays the cooperative: the settlement entitlement minus advances already claimed. */
export function settledPayoutAmount(c: Commitment): bigint {
  const due = c.fx_resolved
    ? c.fx_adjusted_total
    : (c.total_amount * BigInt(c.settlement_bps || 0)) / 10_000n;
  const advance1 = c.advance1_claimed ? (c.total_amount * BigInt(c.advance1_bps)) / 10_000n : 0n;
  const advance2 = c.advance2_claimed ? (c.total_amount * BigInt(c.advance2_bps)) / 10_000n : 0n;
  const remaining = due - advance1 - advance2;
  return remaining > 0n ? remaining : 0n;
}

/**
 * Creates one remainder batch for a settled commitment and its per-member
 * payouts, split by largest remainder so their sum equals the cooperative
 * payout exactly. Repeating it for the same commitment returns the existing
 * batch and creates nothing new. The batch waits for the cooperative's one
 * signature before the worker may send any payout.
 */
export async function createSettlementBatch(
  contractId: string,
  total: bigint,
  actor = "settlement",
): Promise<SettlementBatchResult> {
  if (total <= 0n) {
    return { batchId: "", created: false, createdPayouts: 0, total: total.toString() };
  }
  return inTransaction(async (db) => {
    const existing = (
      await db.query<{ id: string; total_amount: string }>(
        "SELECT id, total_amount::text AS total_amount FROM payout_batches WHERE contract_id = $1 AND tranche = 'remainder'",
        [contractId],
      )
    ).rows[0];
    if (existing) return { batchId: existing.id, created: false, createdPayouts: 0, total: existing.total_amount };

    const batch = (
      await db.query<{ id: string }>(
        `INSERT INTO payout_batches (contract_id, tranche, total_amount, status)
         VALUES ($1, 'remainder', $2, 'pending_approval')
         ON CONFLICT (contract_id, tranche) DO NOTHING
         RETURNING id`,
        [contractId, total.toString()],
      )
    ).rows[0];
    if (!batch) {
      const row = (
        await db.query<{ id: string; total_amount: string }>(
          "SELECT id, total_amount::text AS total_amount FROM payout_batches WHERE contract_id = $1 AND tranche = 'remainder'",
          [contractId],
        )
      ).rows[0]!;
      return { batchId: row.id, created: false, createdPayouts: 0, total: row.total_amount };
    }

    const members = (
      await db.query<{ id: string; share_bps: number }>(
        "SELECT id, share_bps FROM allocation_members WHERE contract_id = $1 ORDER BY id",
        [contractId],
      )
    ).rows;
    const amounts = splitLargestRemainder(
      total,
      members.map((m) => ({ id: m.id, shareBps: m.share_bps })),
    );
    let createdPayouts = 0;
    for (const m of members) {
      const amount = amounts.get(m.id) ?? 0n;
      if (amount <= 0n) continue;
      const row = (
        await db.query<{ id: string }>(
          `INSERT INTO payouts (contract_id, member_id, tranche, amount, batch_id)
           VALUES ($1,$2,'remainder',$3,$4)
           ON CONFLICT (contract_id, member_id, tranche) DO NOTHING RETURNING id`,
          [contractId, m.id, amount.toString(), batch.id],
        )
      ).rows[0];
      if (!row) continue;
      await db.query("INSERT INTO payout_transitions (payout_id, to_status, actor) VALUES ($1, 'pending', $2)", [row.id, actor]);
      await createInvite(db, row.id);
      createdPayouts += 1;
    }
    return { batchId: batch.id, created: true, createdPayouts, total: total.toString() };
  });
}

/** Records the cooperative's explicit approval. Idempotent for an already approved batch. */
export async function approveSettlementBatch(contractId: string, batchId: string, approver: string): Promise<void> {
  const { rows } = await pool.query<{ status: string }>(
    "SELECT status FROM payout_batches WHERE id = $1 AND contract_id = $2",
    [batchId, contractId],
  );
  const row = rows[0];
  if (!row) throw new NotFoundError(`no payout batch ${batchId} for contract ${contractId}`);
  if (row.status === "approved") return;
  if (row.status !== "pending_approval") throw new HttpError(409, `payout batch is ${row.status}`);
  await pool.query(
    "UPDATE payout_batches SET status = 'approved', approved_by = $3, approved_at = now(), updated_at = now() WHERE id = $1 AND contract_id = $2 AND status = 'pending_approval'",
    [batchId, contractId, approver],
  );
}

async function send(adapter: PayoutAdapter, p: Payout): Promise<string> {
  const key = payoutIdempotencyKey(p.contract_id, p.member_hash, p.tranche, p.attempts);
  const { externalId } = await adapter.send({
    key,
    contractId: p.contract_id,
    phone: p.phone!,
    amount: p.amount,
  });
  await pool.query("UPDATE payouts SET external_id = $2, last_error = NULL, updated_at = now() WHERE id = $1", [p.id, externalId]);
  return externalId;
}

/**
 * Stops the provider paying before money moves another way. Throws if it already
 * paid. A send that got no answer is repeated first: its key finds the payment
 * the provider may already hold.
 */
async function withdraw(adapter: PayoutAdapter | null, p: Payout): Promise<void> {
  const mayBeInFlight = !p.external_id && (p.status === "pending" || p.status === "reissued") && !!p.phone;
  if (!p.external_id && !mayBeInFlight) return;
  if (!adapter) {
    if (!p.external_id) return; // SDP is off: nothing was ever sent.
    throw new HttpError(409, "SDP is off, so this payment cannot be withdrawn from the provider");
  }
  const externalId = p.external_id ?? (await send(adapter, p));
  if (!(await adapter.cancel(externalId))) throw new HttpError(409, "the provider has already paid this member");
}

async function close(adapter: PayoutAdapter | null, id: string, to: "paid_cash" | "returned", actor: string, reason: string) {
  if (!reason.trim()) throw new BadRequestError("reason is required");
  const p = await getPayout(id);
  assertCanBecome(p.status, to);
  await withdraw(adapter, p);
  await transition(id, to, actor, reason.trim(), { externalId: null, nextRetryAt: null });
}

export const markCash = (adapter: PayoutAdapter | null, id: string, actor: string, reason: string) =>
  close(adapter, id, "paid_cash", actor, reason);

export const returnToCooperative = (adapter: PayoutAdapter | null, id: string, actor: string, reason: string) =>
  close(adapter, id, "returned", actor, reason);

/** "Resend invite": withdraws the old payment and queues a fresh one. */
export async function reissue(adapter: PayoutAdapter | null, id: string, actor: string): Promise<void> {
  const p = await getPayout(id);
  assertCanBecome(p.status, "reissued");
  await withdraw(adapter, p);
  await transition(id, "reissued", actor, null, { externalId: null, attempts: p.attempts + 1, nextRetryAt: null, lastError: null });
}

/** Changes where the next send goes. A payment already held by the provider needs a resend too. */
export async function correctPhone(id: string, rawPhone: string, actor: string): Promise<void> {
  const phone = normalizeNigerianPhone(rawPhone);
  if (!phone) throw new BadRequestError("phoneNumber is not a valid Nigerian mobile number");
  const p = await getPayout(id);
  const { rowCount } = await pool.query(
    "UPDATE allocation_members SET payout_phone = $2 WHERE id = $1 AND erased_at IS NULL",
    [p.member_id, phone],
  );
  if (!rowCount) throw new HttpError(409, "this member's contact details have been erased");
  await pool.query(
    "INSERT INTO payout_transitions (payout_id, from_status, to_status, actor, reason) VALUES ($1,$2,$2,$3,'phone corrected')",
    [id, p.status, actor],
  );
}

export interface RunOptions {
  adapter: PayoutAdapter;
  sms: SmsProvider;
  now?: Date;
  escalateAfterDays?: number;
  log?: (message: string) => void;
}

/** The worker: sends, reads provider status, retries, reminds and escalates. */
export async function runPayouts({ adapter, sms, now = new Date(), escalateAfterDays, log = console.warn }: RunOptions) {
  const days = escalateAfterDays ?? Number(process.env.PAYOUT_ESCALATE_DAYS ?? 7);
  if (!Number.isFinite(days) || days <= 0) throw new Error("PAYOUT_ESCALATE_DAYS must be a positive number");
  const escalateBefore = now.getTime() - days * DAY;

  for (const listed of await listPayouts()) {
    let p = listed;
    try {
      // A settlement batch waits for the cooperative's one signature (#518).
      if (p.batch_id && p.batch_status !== "approved") continue;
      if (p.status === "failed" && p.next_retry_at && p.next_retry_at <= now) {
        await transition(p.id, "pending", "worker", "scheduled retry", { nextRetryAt: null });
        p = await getPayout(p.id);
      }
      if ((p.status === "pending" || p.status === "reissued") && !p.external_id && p.phone) {
        p.external_id = await send(adapter, p);
      }
      const remote = p.external_id && p.status !== "failed" ? await adapter.get(p.external_id) : null;
      if (remote?.status === "paid") {
        await transition(p.id, "paid", "worker");
        if (remote.txHash) await pool.query("UPDATE payouts SET provider_tx_hash = $2 WHERE id = $1", [p.id, remote.txHash]);
        continue;
      }
      if (remote?.status === "unclaimed" && p.status !== "unclaimed") {
        await transition(p.id, "unclaimed", "worker");
        p.status = "unclaimed";
      }
      if (remote?.status === "failed") {
        const delay = RETRY_DELAYS_MS[p.attempts];
        await transition(p.id, "failed", "worker", "provider reported failure", {
          externalId: null,
          attempts: p.attempts + 1,
          nextRetryAt: delay === undefined ? null : new Date(now.getTime() + delay),
          lastError: "provider reported failure",
        });
        p.status = "failed";
        p.attempts += 1;
      }
      if (p.status === "unclaimed" && p.phone && (!p.reminded_at || now.getTime() - p.reminded_at.getTime() >= REMIND_EVERY_MS)) {
        await sms.send(p.phone, REMINDER_TEXT);
        await pool.query("UPDATE payouts SET reminded_at = $2 WHERE id = $1", [p.id, now]);
      }
      const exhausted = p.status === "failed" && p.attempts > RETRY_DELAYS_MS.length;
      if (!p.escalated_at && (exhausted || p.created_at.getTime() <= escalateBefore)) {
        await pool.query("UPDATE payouts SET escalated_at = $2 WHERE id = $1", [p.id, now]);
        log(`payout ${p.id} on ${p.contract_id} escalated to the cooperative lead (${p.status})`);
      }
    } catch (err) {
      // One member's problem must not stop everyone else's payment.
      log(`payout ${p.id}: ${(err as Error).message}`);
      await pool.query("UPDATE payouts SET last_error = $2 WHERE id = $1", [p.id, (err as Error).message]);
    }
  }
}

export function maskPhone(phone: string | null): string | null {
  return phone ? `•••• ${phone.slice(-4)}` : null;
}

export type ClaimChoice = "cash_out" | "keep";

export interface PayoutClaim {
  token: string;
  payoutId: string;
  contractId: string;
  tranche: Tranche;
  amount: string;
  status: PayoutStatus;
  choice: ClaimChoice | null;
  chosenAt: string | null;
  expiresAt: string;
  commitment: {
    contractId: string;
    status: string;
    totalAmount: string;
    createdAt: string;
  };
}

function claimExpired(row: { expires_at: Date }): boolean {
  return new Date(row.expires_at).getTime() <= Date.now();
}

async function loadClaim(token: string, db: Pick<PoolClient, "query"> = pool): Promise<PayoutClaim> {
  if (!/^[a-f0-9]{32,128}$/i.test(token)) throw new BadRequestError("claim token is invalid");
  const row = (
    await db.query<{
      token: string;
      payout_id: string;
      contract_id: string;
      tranche: Tranche;
      amount: string;
      status: PayoutStatus;
      choice: ClaimChoice | null;
      chosen_at: Date | null;
      expires_at: Date;
      contract_status: string;
      total_amount: string;
      created_at: Date;
    }>(
      `SELECT i.token, p.id AS payout_id, p.contract_id, p.tranche, p.amount::text AS amount, p.status,
              i.choice, i.chosen_at, i.expires_at,
              coalesce(c.status, 'Unknown') AS contract_status,
              coalesce(c.total_amount::text, '0') AS total_amount,
              coalesce(c.created_at, p.created_at) AS created_at
       FROM payout_invites i
       JOIN payouts p ON p.id = i.payout_id
       LEFT JOIN commitments c ON c.contract_id = p.contract_id
       WHERE i.token = $1`,
      [token],
    )
  ).rows[0];
  if (!row) throw new NotFoundError("claim invite not found");
  if (claimExpired(row)) throw new HttpError(410, "claim invite has expired");
  return {
    token: row.token,
    payoutId: row.payout_id,
    contractId: row.contract_id,
    tranche: row.tranche,
    amount: row.amount,
    status: row.status,
    choice: row.choice,
    chosenAt: row.chosen_at ? new Date(row.chosen_at).toISOString() : null,
    expiresAt: new Date(row.expires_at).toISOString(),
    commitment: {
      contractId: row.contract_id,
      status: row.contract_status,
      totalAmount: row.total_amount,
      createdAt: new Date(row.created_at).toISOString(),
    },
  };
}

/** Public claim landing data for one SMS invite. Never returns a phone number or member hash. */
export async function getPayoutClaim(token: string): Promise<PayoutClaim> {
  return loadClaim(token);
}

/** Records the member's choice once. A second, different choice is rejected. */
export async function choosePayoutClaim(token: string, choice: ClaimChoice): Promise<PayoutClaim> {
  if (choice !== "cash_out" && choice !== "keep") {
    throw new BadRequestError("choice must be cash_out or keep");
  }
  return inTransaction(async (db) => {
    const current = await loadClaim(token, db);
    if (current.choice && current.choice !== choice) {
      throw new HttpError(409, `choice is already ${current.choice}`);
    }
    if (!current.choice) {
      await db.query("UPDATE payout_invites SET choice = $2, chosen_at = now() WHERE token = $1", [token, choice]);
      await db.query(
        "INSERT INTO payout_transitions (payout_id, from_status, to_status, actor, reason) VALUES ($1,$2,$2,'member','claim choice recorded')",
        [current.payoutId, current.status],
      );
    }
    return loadClaim(token, db);
  });
}
