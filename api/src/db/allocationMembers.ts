import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { pool } from "./pool.js";

/**
 * Off-chain half of the PRD §4.8/§16.1 allocation ledger — see migration
 * 005_allocation_members.sql for the schema and the NDPA-erasability
 * reasoning. The contract (HarvestLock-Contracts) only ever sees
 * `member_hash`/`share_bps`; this module is the only place a phone
 * number and the salt that hashed it ever meet.
 */

export interface StagedAllocationMember {
  phoneNumber: string;
  shareBps: number;
  /** Optional Stellar payout address (G...) for Rung 2/3 direct payouts. */
  payoutAddress?: string | null;
  /** Hex-encoded, fresh per member — never reused. */
  salt: string;
  /** Hex-encoded HMAC-SHA256(salt, phoneNumber) — what actually goes on-chain. */
  memberHash: string;
  /**
   * Issue #547/#551: a fresh 4-digit USSD PIN, in the clear only here and
   * in the one entitlement SMS that carries it (notifications.ts). Never
   * persisted in plaintext -- recordAllocationMembers stores only its
   * salted hash.
   */
  pin: string;
  pinSalt: string;
  pinHash: string;
}

export interface AllocationMemberRow {
  id: string;
  contract_id: string;
  share_bps: number;
  member_hash: string;
  payout_address: string | null;
  created_at: string;
  erased_at: string | null;
}

export interface RecordedAllocationMember {
  id: string;
  shareBps: number;
  phoneNumber: string;
  /** Plaintext PIN, carried through only so the caller can put it in the entitlement SMS. */
  pin: string;
}

function hashPin(salt: string, pin: string): string {
  return createHmac("sha256", Buffer.from(salt, "hex")).update(pin).digest("hex");
}

/**
 * Computes the salt+hash for each member without writing anything yet —
 * the caller builds the on-chain `set_allocation` transaction from these
 * hashes first; only once that transaction actually lands should
 * `recordAllocationMembers` persist the phone-number mapping (see
 * `/transactions/submit`'s `allocationMembers` handling in server.ts).
 * Staging and persisting are deliberately separate calls so a proposal
 * that's built but never submitted doesn't leave an orphaned off-chain
 * row referencing a hash nobody ever put on-chain.
 */
export function stageAllocationMembers(
  members: { phoneNumber: string; shareBps: number; payoutAddress?: string | null }[],
): StagedAllocationMember[] {
  return members.map((m) => {
    const salt = randomBytes(32).toString("hex");
    const memberHash = createHmac("sha256", Buffer.from(salt, "hex")).update(m.phoneNumber).digest("hex");
    const payoutAddress = typeof m.payoutAddress === "string" && m.payoutAddress.trim() ? m.payoutAddress.trim() : null;
    const pin = String(randomInt(0, 10_000)).padStart(4, "0");
    const pinSalt = randomBytes(32).toString("hex");
    const pinHash = hashPin(pinSalt, pin);
    return { phoneNumber: m.phoneNumber, shareBps: m.shareBps, payoutAddress, salt, memberHash, pin, pinSalt, pinHash };
  });
}

/**
 * Persists the phone-number mapping once the on-chain `set_allocation`
 * call has actually succeeded. Returns each member's generated id,
 * share and plaintext PIN so the caller (server.ts) can queue the
 * `allocation_recorded` SMS -- the only place that PIN is ever sent.
 */
export async function recordAllocationMembers(
  contractId: string,
  members: StagedAllocationMember[],
): Promise<RecordedAllocationMember[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out: RecordedAllocationMember[] = [];
    for (const m of members) {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO allocation_members (contract_id, phone_number, share_bps, payout_address, salt, member_hash, ussd_pin_hash, ussd_pin_salt)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [contractId, m.phoneNumber, m.shareBps, m.payoutAddress ?? null, m.salt, m.memberHash, m.pinHash, m.pinSalt],
      );
      out.push({ id: rows[0]!.id, shareBps: m.shareBps, phoneNumber: m.phoneNumber, pin: m.pin });
    }
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Verifies a USSD-entered PIN against the stored hash. Null `pinHash`/
 * `pinSalt` (never set, or erased) always fails closed.
 */
export function verifyUssdPin(pinHash: string | null, pinSalt: string | null, candidate: string): boolean {
  if (!pinHash || !pinSalt) return false;
  const expected = Buffer.from(hashPin(pinSalt, candidate), "hex");
  const given = Buffer.from(pinHash, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Never returns `phone_number` — no auth/session model exists yet (PRD
 * §17/MVP framing), so there's no way to gate who's allowed to see PII
 * through this API. Callers get the anonymized economic record
 * (`share_bps`, `member_hash`, `payout_address`, whether it's been erased); the phone
 * number itself is write-only through this API.
 */
export async function getAllocationMembers(contractId: string): Promise<AllocationMemberRow[]> {
  const { rows } = await pool.query<AllocationMemberRow>(
    `SELECT id, contract_id, share_bps, member_hash, payout_address, created_at, erased_at
     FROM allocation_members WHERE contract_id = $1 ORDER BY created_at`,
    [contractId],
  );
  return rows;
}

/**
 * NDPA s.34 erasure: nulls out `phone_number`, leaving `share_bps`/
 * `member_hash` intact. Idempotent — erasing an already-erased row is a
 * no-op, not an error. Returns false if no row with this hash exists at
 * all (a genuinely unknown hash, not just an already-erased one).
 */
export async function eraseAllocationMember(memberHash: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE allocation_members
     SET phone_number = NULL, payout_phone = NULL, salt = NULL,
         ussd_pin_hash = NULL, ussd_pin_salt = NULL,
         erased_at = COALESCE(erased_at, now())
     WHERE member_hash = $1`,
    [memberHash],
  );
  return (rowCount ?? 0) > 0;
}
