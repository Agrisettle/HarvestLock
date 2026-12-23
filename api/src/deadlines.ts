import type { PoolClient } from "pg";
import { pool } from "./db/pool.js";
import type { Commitment } from "./stellar/client.js";
import { normalizeNigerianPhone, type SmsProvider } from "./sms/provider.js";
import type { EmailProvider } from "./email/provider.js";

/**
 * Deadline scheduler (issue #544). Every open window on a commitment
 * gets reminders before it closes — SMS and email at T-7d and T-1d
 * and at close to the party who must act, plus a "you can now act"
 * notice to the counterparty when the window closes (the moment a
 * reclaim/default path opens, see docs/contract-glossary.md).
 *
 * The schedule is derived, never hand-maintained: `computeDeadlines`
 * reads the commitment view (the same fields src/calendar.ts feeds
 * publish), `recomputeSchedule` reconciles the reminder outbox with
 * that derivation, and it runs on every recorded event (hooks.ts)
 * plus a periodic sweep for contacts registered later. "Never sent
 * twice" is structural, in three layers:
 *   1. UNIQUE (contract, kind, deadline instant, recipient, channel,
 *      reminder) — recomputation cannot create a second row;
 *   2. dispatch claims rows with SKIP LOCKED before sending, so two
 *      dispatchers never send the same row;
 *   3. `sent` is terminal (the sms_messages rule): a failed send goes
 *      back to `pending`, a succeeded one is never touched again.
 * A moved deadline is a new instant (new rows); rows for the old
 * instant that have not sent yet are `superseded`, not sent.
 */

export const MAX_REMINDER_ATTEMPTS = 5;
const DAY_SECS = 24 * 60 * 60;
const RETRY_DELAY_MS = 15 * 60_000;
const STALE_CLAIM_MS = 5 * 60_000;

const TERMINAL = new Set(["Settled", "Cancelled", "Defaulted", "Forfeited"]);

/** The view fields deadlines derive from. Accepts numbers/strings too so an event snapshot payload qualifies. */
export interface DeadlineFields {
  status: string;
  buyer: string;
  cooperative: string;
  warehouse_operator: string;
  delivery_deadline: bigint | number | string;
  advance1_deadline: bigint | number | string;
  advance1_claimed: boolean;
  advance1_expired: boolean;
  advance2_deadline: bigint | number | string;
  advance2_claimed: boolean;
  advance2_expired: boolean;
  remainder_deadline: bigint | number | string;
  remainder_funded: boolean;
  fx_resolved: boolean;
  fx_shortfall_amount: bigint | number | string;
  fx_shortfall_funded: boolean;
  fx_shortfall_deadline: bigint | number | string;
  dispute_deadline: bigint | number | string;
}

function toSecs(v: bigint | number | string): number {
  const n = typeof v === "bigint" ? Number(v) : typeof v === "string" ? Number(BigInt(v)) : v;
  return Number.isFinite(n) ? n : 0;
}

export interface DeadlineWindow {
  kind: string;
  label: string;
  deadlineAtSecs: number;
  /** Parties whose window is closing; they get the T-7d/T-1d/at-close reminders. */
  responsible: string[];
  /** Parties who gain an action at close; they get the `window-open` notice. */
  counterparty: string[];
}

/**
 * The open windows of one commitment and who must act in each, from
 * the view. Inclusion mirrors src/calendar.ts `deadlineEvents` (the
 * iCalendar feed): a window is listed only while it still matters.
 */
export function computeDeadlines(c: DeadlineFields): DeadlineWindow[] {
  if (TERMINAL.has(c.status)) return [];
  const out: DeadlineWindow[] = [];
  const add = (kind: string, secs: bigint | number | string, label: string, responsible: string[], counterparty: string[]) => {
    const at = toSecs(secs);
    if (at <= 0) return;
    out.push({ kind, label, deadlineAtSecs: at, responsible: [...new Set(responsible)], counterparty: [...new Set(counterparty)] });
  };
  if (!c.advance1_claimed && !c.advance1_expired) {
    add("advance1_claim", c.advance1_deadline, "advance 1 claim window", [c.cooperative], [c.buyer]);
  }
  if (!c.advance2_claimed && !c.advance2_expired) {
    add("advance2_claim", c.advance2_deadline, "advance 2 claim window", [c.cooperative], [c.buyer]);
  }
  if (!c.remainder_funded) {
    add("remainder_funding", c.remainder_deadline, "remainder funding window", [c.buyer], [c.cooperative]);
  }
  if (c.status !== "Delivered") {
    add("delivery", c.delivery_deadline, "delivery window", [c.cooperative, c.warehouse_operator], [c.buyer]);
  }
  if (c.fx_resolved && toSecs(c.fx_shortfall_amount) > 0 && !c.fx_shortfall_funded) {
    add("fx_shortfall", c.fx_shortfall_deadline, "FX shortfall funding window", [c.buyer], [c.cooperative]);
  }
  if (c.status === "Disputed") {
    add("dispute_resolution", c.dispute_deadline, "dispute window", [c.buyer, c.cooperative], []);
  }
  return out;
}

export type ReminderKind = "t-7d" | "t-1d" | "at-close" | "window-open";

export interface DesiredReminder {
  deadlineKind: string;
  deadlineAt: Date;
  sendAt: Date;
  recipient: string;
  reminderKind: ReminderKind;
  label: string;
}

/**
 * The full reminder set one commitment's windows imply, before
 * channel expansion (a recipient unreachable on a channel simply
 * gets no row for it — see recomputeSchedule).
 */
export function desiredReminders(contractId: string, c: DeadlineFields): DesiredReminder[] {
  void contractId;
  const out: DesiredReminder[] = [];
  for (const w of computeDeadlines(c)) {
    const at = w.deadlineAtSecs * 1000;
    for (const recipient of w.responsible) {
      out.push({ deadlineKind: w.kind, deadlineAt: new Date(at), sendAt: new Date(at - 7 * DAY_SECS * 1000), recipient, reminderKind: "t-7d", label: w.label });
      out.push({ deadlineKind: w.kind, deadlineAt: new Date(at), sendAt: new Date(at - DAY_SECS * 1000), recipient, reminderKind: "t-1d", label: w.label });
      out.push({ deadlineKind: w.kind, deadlineAt: new Date(at), sendAt: new Date(at), recipient, reminderKind: "at-close", label: w.label });
    }
    for (const recipient of w.counterparty) {
      out.push({ deadlineKind: w.kind, deadlineAt: new Date(at), sendAt: new Date(at), recipient, reminderKind: "window-open", label: w.label });
    }
  }
  return out;
}

export interface PartyContact {
  address: string;
  email: string | null;
  phone: string | null;
}

/** Registers/replaces how a party can be reached. Validated here so dispatch never guesses at an address. */
export async function setPartyContact(address: string, contact: { email?: string | null; phone?: string | null }): Promise<PartyContact> {
  const email = contact.email?.trim() || null;
  const phoneRaw = contact.phone?.trim() || null;
  if (email && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254)) {
    throw new Error(`email is not a valid email address: ${email}`);
  }
  const phone = phoneRaw ? normalizeNigerianPhone(phoneRaw) : null;
  if (phoneRaw && !phone) throw new Error(`phone is not a recognisable Nigerian mobile number: ${phoneRaw}`);
  if (!email && !phone) throw new Error("provide an email or a phone number");
  const { rows } = await pool.query<{ address: string; email: string | null; phone: string | null }>(
    `INSERT INTO party_contacts (address, email, phone) VALUES ($1, $2, $3)
      ON CONFLICT (address) DO UPDATE SET email = EXCLUDED.email, phone = EXCLUDED.phone, updated_at = now()
      RETURNING address, email, phone`,
    [address, email, phone],
  );
  return rows[0]!;
}

export async function getPartyContact(address: string): Promise<PartyContact | null> {
  const { rows } = await pool.query<PartyContact>(
    `SELECT address, email, phone FROM party_contacts WHERE address = $1`,
    [address],
  );
  return rows[0] ?? null;
}

export async function deletePartyContact(address: string): Promise<boolean> {
  const { rowCount } = await pool.query(`DELETE FROM party_contacts WHERE address = $1`, [address]);
  return (rowCount ?? 0) > 0;
}

export interface RecomputeResult {
  created: number;
  superseded: number;
  desired: number;
}

type DbClient = PoolClient;

async function contactsFor(client: DbClient, addresses: string[]): Promise<Map<string, PartyContact>> {
  const map = new Map<string, PartyContact>();
  if (addresses.length === 0) return map;
  const { rows } = await client.query<PartyContact>(
    `SELECT address, email, phone FROM party_contacts WHERE address = ANY($1::text[])`,
    [addresses],
  );
  for (const r of rows) map.set(r.address, r);
  return map;
}

function reminderKey(contractId: string, d: DesiredReminder, channel: string): string {
  return [contractId, d.deadlineKind, d.deadlineAt.toISOString(), d.recipient, channel, d.reminderKind].join(" ");
}

/**
 * Reconciles the outbox with what the view now implies. Safe to call
 * any number of times (concurrently included): the per-contract lock
 * serialises recomputation and the UNIQUE key makes inserts
 * idempotent. Returns what changed so callers/tests can assert the
 * recalculation actually happened on an event.
 */
export async function recomputeSchedule(
  contractId: string,
  commitment: DeadlineFields,
  now: Date = new Date(),
): Promise<RecomputeResult> {
  void now;
  const desired = desiredReminders(contractId, commitment);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`deadlines:${contractId}`]);
    const contacts = await contactsFor(client, [...new Set(desired.map((d) => d.recipient))]);

    interface PendingRow {
      id: string;
      deadline_kind: string;
      deadline_at: Date;
      recipient: string;
      channel: string;
      reminder_kind: ReminderKind;
    }
    const { rows: pending } = await client.query<PendingRow>(
      `SELECT id, deadline_kind, deadline_at, recipient, channel, reminder_kind
         FROM deadline_reminders WHERE contract_id = $1 AND status = 'pending'`,
      [contractId],
    );
    const desiredKeys = new Set<string>();
    let superseded = 0;
    // Supersede first (below, against the full desired key set) so a
    // moved deadline's stale rows never dispatch.
    const pendingKeys = new Map<string, string>();
    for (const r of pending) {
      pendingKeys.set(
        [contractId, r.deadline_kind, new Date(r.deadline_at).toISOString(), r.recipient, r.channel, r.reminder_kind].join(" "),
        r.id,
      );
    }

    // A skipped reminder (contact missing at send time) or a superseded
    // one (window moved away) may be wanted again later. Re-arm that
    // same row instead of inserting a duplicate; `sent` stays terminal
    // through the UNIQUE key, so a reminder is still never sent twice.
    interface ReactiveRow {
      id: string;
      deadline_kind: string;
      deadline_at: Date;
      recipient: string;
      channel: string;
      reminder_kind: ReminderKind;
      status: string;
    }
    const { rows: reactive } = await client.query<ReactiveRow>(
      `SELECT id, deadline_kind, deadline_at, recipient, channel, reminder_kind, status
         FROM deadline_reminders WHERE contract_id = $1 AND status IN ('skipped', 'superseded')`,
      [contractId],
    );
    const reactiveByKey = new Map<string, ReactiveRow>();
    for (const r of reactive) {
      const key = [
        contractId,
        r.deadline_kind,
        new Date(r.deadline_at).toISOString(),
        r.recipient,
        r.channel,
        r.reminder_kind,
      ].join("\u0000");
      reactiveByKey.set(key, r);
    }

    let created = 0;
    for (const d of desired) {
      const contact = contacts.get(d.recipient);
      const channels: Array<"sms" | "email"> = [];
      if (contact?.phone) channels.push("sms");
      if (contact?.email) channels.push("email");
      for (const channel of channels) {
        const key = reminderKey(contractId, d, channel);
        desiredKeys.add(key);
        if (pendingKeys.has(key)) continue;
        const reactiveRow = reactiveByKey.get(key);
        if (reactiveRow) {
          const reactivated = await client.query(
            `UPDATE deadline_reminders
                SET status = 'pending', attempts = 0, send_at = $2, last_error = NULL,
                    claimed_at = NULL, updated_at = now()
              WHERE id = $1 AND status IN ('skipped', 'superseded')`,
            [reactiveRow.id, d.sendAt],
          );
          created += reactivated.rowCount ?? 0;
          reactiveByKey.delete(key);
          pendingKeys.set(key, reactiveRow.id);
          continue;
        }
        const inserted = await client.query(
          `INSERT INTO deadline_reminders
             (contract_id, deadline_kind, deadline_at, send_at, recipient, channel, reminder_kind)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (contract_id, deadline_kind, deadline_at, recipient, channel, reminder_kind) DO NOTHING
           RETURNING id`,
          [contractId, d.deadlineKind, d.deadlineAt, d.sendAt, d.recipient, channel, d.reminderKind],
        );
        created += inserted.rowCount ?? 0;
      }
    }

    for (const [key, id] of pendingKeys) {
      if (desiredKeys.has(key)) continue;
      // A pending row whose recipient currently has no contact on that
      // channel also lands here and is superseded; if a contact is
      // registered later the sweep recreates it (the sent-history row,
      // if any, still blocks a re-send via the UNIQUE key).
      const updated = await client.query(
        `UPDATE deadline_reminders SET status = 'superseded', updated_at = now()
          WHERE id = $1 AND status = 'pending'`,
        [id],
      );
      superseded += updated.rowCount ?? 0;
    }
    await client.query("COMMIT");
    return { created, superseded, desired: desiredKeys.size };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export function reminderText(kind: ReminderKind, label: string, contractId: string, deadlineAt: Date): string {
  const short = `${contractId.slice(0, 6)}…${contractId.slice(-4)}`;
  const when = deadlineAt.toISOString();
  switch (kind) {
    case "t-7d":
      return `HarvestLock reminder: the ${label} for commitment ${short} closes in 7 days (${when}). Please act before then.`;
    case "t-1d":
      return `HarvestLock reminder: the ${label} for commitment ${short} closes tomorrow (${when}). Please act today.`;
    case "at-close":
      return `HarvestLock notice: the ${label} for commitment ${short} has closed (${when}).`;
    case "window-open":
      return `HarvestLock notice: the ${label} for commitment ${short} has closed (${when}) — you can now act on it.`;
  }
}

export interface DispatchResult {
  sent: number;
  retrying: number;
  failed: number;
  skipped: number;
}

interface DueRow {
  id: string;
  contract_id: string;
  deadline_kind: string;
  deadline_at: Date;
  recipient: string;
  channel: "sms" | "email";
  reminder_kind: ReminderKind;
  attempts: number;
}

/**
 * Sends every due reminder exactly once (claim-then-send, like
 * sms_messages). The contact is re-read at send time: a party who
 * erased their contact after queueing is skipped, never texted at a
 * stale number. A provider failure returns the row to `pending` with
 * a retry delay until MAX_REMINDER_ATTEMPTS, then `failed`.
 */
export async function dispatchDueReminders(
  opts: { sms: SmsProvider; email: EmailProvider; now?: Date; limit?: number },
): Promise<DispatchResult> {
  const now = opts.now ?? new Date();
  const { rows } = await pool.query<DueRow>(
    `WITH claim AS (
       SELECT id FROM deadline_reminders
        WHERE (status = 'pending' AND send_at <= $1)
           OR (status = 'sending' AND claimed_at < $1 - ($2::text || ' milliseconds')::interval)
        ORDER BY send_at, id
        FOR UPDATE SKIP LOCKED
        LIMIT $3
     )
     UPDATE deadline_reminders r
        SET status = 'sending', attempts = r.attempts + 1, claimed_at = $1, updated_at = $1
       FROM claim WHERE r.id = claim.id
       RETURNING r.id, r.contract_id, r.deadline_kind, r.deadline_at, r.recipient, r.channel, r.reminder_kind, r.attempts`,
    [now, String(STALE_CLAIM_MS), opts.limit ?? 100],
  );

  const result: DispatchResult = { sent: 0, retrying: 0, failed: 0, skipped: 0 };
  for (const row of rows) {
    const finish = async (status: "sent" | "pending" | "failed" | "skipped", lastError: string | null = null, retryAt?: Date) => {
      await pool.query(
        `UPDATE deadline_reminders
            SET status = $2, last_error = $3, sent_at = CASE WHEN $2 = 'sent' THEN $4 ELSE sent_at END,
                send_at = COALESCE($5, send_at), updated_at = now()
          WHERE id = $1`,
        [row.id, status, lastError, now, retryAt ?? null],
      );
    };
    const contact = await getPartyContact(row.recipient);
    const destination = row.channel === "sms" ? contact?.phone : contact?.email;
    if (!destination) {
      await finish("skipped", row.channel === "sms" ? "no phone number on file for recipient" : "no email address on file for recipient");
      result.skipped++;
      continue;
    }
    const label = labelFor(row.deadline_kind);
    const text = reminderText(row.reminder_kind, label, row.contract_id, new Date(row.deadline_at));
    try {
      if (row.channel === "sms") {
        const to = normalizeNigerianPhone(destination);
        if (!to) {
          await finish("skipped", "phone number is not a recognisable Nigerian mobile number");
          result.skipped++;
          continue;
        }
        await opts.sms.send(to, text);
      } else {
        await opts.email.send({ to: destination, subject: `HarvestLock: ${label} reminder`, text });
      }
      await finish("sent");
      result.sent++;
    } catch (err) {
      const giveUp = row.attempts >= MAX_REMINDER_ATTEMPTS;
      await finish(giveUp ? "failed" : "pending", err instanceof Error ? err.message : String(err), new Date(now.getTime() + RETRY_DELAY_MS));
      if (giveUp) result.failed++;
      else result.retrying++;
    }
  }
  return result;
}

const KIND_LABELS: Record<string, string> = {
  advance1_claim: "advance 1 claim window",
  advance2_claim: "advance 2 claim window",
  remainder_funding: "remainder funding window",
  delivery: "delivery window",
  fx_shortfall: "FX shortfall funding window",
  dispute_resolution: "dispute window",
};

function labelFor(kind: string): string {
  return KIND_LABELS[kind] ?? kind;
}

export interface SweepResult {
  contracts: number;
  unreadable: number;
  created: number;
  superseded: number;
  dispatch: DispatchResult;
}

/**
 * Periodic catch-up: recompute every active commitment from a live
 * chain read (covers contacts registered after the last event, and
 * windows that closed with nobody observing), then dispatch due
 * reminders. Per-contract read failures are counted, not fatal —
 * the next sweep retries.
 */
export async function sweepDeadlines(opts: {
  fetchCommitment: (contractId: string) => Promise<Commitment>;
  sms: SmsProvider;
  email: EmailProvider;
  now?: Date;
  log?: (msg: string) => void;
}): Promise<SweepResult> {
  const { rows } = await pool.query<{ contract_id: string }>(
    `SELECT contract_id FROM commitments WHERE status NOT IN ('Settled', 'Cancelled', 'Defaulted', 'Forfeited')
      ORDER BY created_at, contract_id`,
  );
  let unreadable = 0;
  let created = 0;
  let superseded = 0;
  for (const { contract_id } of rows) {
    try {
      const commitment = await opts.fetchCommitment(contract_id);
      const r = await recomputeSchedule(contract_id, commitment, opts.now);
      created += r.created;
      superseded += r.superseded;
    } catch (err) {
      unreadable++;
      opts.log?.(`deadline sweep: skipping unreadable commitment ${contract_id}: ${(err as Error).message}`);
    }
  }
  const dispatch = await dispatchDueReminders({ sms: opts.sms, email: opts.email, now: opts.now });
  return { contracts: rows.length, unreadable, created, superseded, dispatch };
}
