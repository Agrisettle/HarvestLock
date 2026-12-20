import { pool } from "./pool.js";
import { computeStanding, RULES_V1, type ComputedStanding, type StandingEventInput, type StandingEventType } from "../reputation/engine.js";

/**
 * Off-chain reputation/strikes tracking — see migration 002_reputation.sql
 * for the schema and the product reasoning. This module is the only thing
 * that writes to `party_standing`/`standing_events`; callers describe what
 * happened (`recordBuyerDefault`/`recordCooperativeForfeiture`), they don't
 * touch SQL themselves.
 */

export interface PartyStanding {
  address: string;
  strike_count: number;
  barred: boolean;
  barred_reason: string | null;
  barred_at: string | null;
  score: number | null;
  rules_version: string | null;
  on_time_delivery_count: number;
  disputes_won: number;
  disputes_lost: number;
  cancellations: number;
  recomputed_at: string | null;
}

export interface StandingEventRow {
  id: number;
  address: string;
  contract_id: string;
  event_type: StandingEventType;
  detail: Record<string, unknown>;
  created_at: string;
  appeal_granted: boolean;
}

const FORFEITURE_STRIKES_BEFORE_BAR = 3;

/** Null if the address has no standing row yet — i.e. never barred or struck. */
export async function getStanding(address: string): Promise<PartyStanding | null> {
  const { rows } = await pool.query<PartyStanding>("SELECT * FROM party_standing WHERE address = $1", [address]);
  return rows[0] ?? null;
}

/**
 * Buyer default: immediate, permanent bar on first occurrence — no strike
 * counter needed for this direction, per this session's product decision
 * (asymmetric with cooperative forfeiture, deliberately — see
 * site/roles.html).
 *
 * Exactly-once is keyed on `standing_events`' UNIQUE (contract_id,
 * event_type), not on the caller having observed a status transition:
 * the event insert (and only it) decides whether the bar is applied. Two
 * concurrent first reads of the same already-Defaulted contract therefore
 * can't double-apply, and a retry after a failed attempt still lands
 * because the failed transaction rolled the event insert back too.
 * Calling this again for a different contract defaulting the same buyer
 * inserts a new event but COALESCE still keeps the original
 * `barred_reason`/`barred_at`.
 */
export async function recordBuyerDefault(address: string, contractId: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: inserted } = await client.query<{ id: string }>(
      `INSERT INTO standing_events (address, contract_id, event_type)
       VALUES ($1, $2, 'buyer_default')
       ON CONFLICT (contract_id, event_type) DO NOTHING
       RETURNING id`,
      [address, contractId],
    );
    if (inserted.length === 1) {
      await client.query(
        `INSERT INTO party_standing (address, barred, barred_reason, barred_at)
         VALUES ($1, TRUE, 'buyer_default', now())
         ON CONFLICT (address) DO UPDATE SET
           barred = TRUE,
           barred_reason = COALESCE(party_standing.barred_reason, 'buyer_default'),
           barred_at = COALESCE(party_standing.barred_at, now())`,
        [address],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Cooperative forfeiture: graduated — increments the strike count, only
 * bars once it reaches `FORFEITURE_STRIKES_BEFORE_BAR`. Returns the
 * standing row after the update so callers can tell whether this specific
 * call was the one that crossed the threshold.
 *
 * Like recordBuyerDefault, the `standing_events` insert is the
 * exactly-once gate: a duplicate (contract_id, event_type) does no
 * counter work and returns the current standing unchanged. The event and
 * the standing update share one transaction, so a failure can never leave
 * the event recorded without its strike (which would lose the strike
 * forever) or the strike without its event.
 */
export async function recordCooperativeForfeiture(address: string, contractId: string): Promise<PartyStanding> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: inserted } = await client.query<{ id: string }>(
      `INSERT INTO standing_events (address, contract_id, event_type)
       VALUES ($1, $2, 'cooperative_forfeiture')
       ON CONFLICT (contract_id, event_type) DO NOTHING
       RETURNING id`,
      [address, contractId],
    );

    if (inserted.length === 0) {
      const { rows } = await client.query<PartyStanding>("SELECT * FROM party_standing WHERE address = $1", [
        address,
      ]);
      const existing = rows[0];
      if (!existing) {
        throw new Error(`standing event exists for ${contractId} but no standing row exists for ${address}`);
      }
      await client.query("COMMIT");
      return existing;
    }

    const { rows } = await client.query<PartyStanding>(
      `INSERT INTO party_standing (address, strike_count)
       VALUES ($1, 1)
       ON CONFLICT (address) DO UPDATE SET
         strike_count = party_standing.strike_count + 1
       RETURNING *`,
      [address],
    );
    let standing = rows[0]!;

    if (!standing.barred && standing.strike_count >= FORFEITURE_STRIKES_BEFORE_BAR) {
      const { rows: barredRows } = await client.query<PartyStanding>(
        `UPDATE party_standing SET barred = TRUE, barred_reason = 'cooperative_forfeiture_3x', barred_at = now()
         WHERE address = $1
         RETURNING *`,
        [address],
      );
      standing = barredRows[0]!;
    }

    await client.query("COMMIT");
    return standing;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Reputation v2 (#568): records one event of any type into the same
 * `standing_events` table `recordBuyerDefault`/`recordCooperativeForfeiture`
 * already write to, with the same (contract_id, event_type) exactly-once
 * key. `detail` is a free-form bag the engine itself never reads (see
 * engine.ts's doc comment) — it exists purely so a human or an appeal
 * reviewer looking at the audit trail has context beyond the bare type.
 * Does not touch `party_standing` — unlike the two v1-specific functions
 * above, this one never updates the live score itself; `recomputeStanding`
 * (driven by the event indexer or `scripts/recompute-reputation.ts`) does
 * that, deliberately separately, so recording an event and scoring it are
 * two steps an indexer can retry independently.
 */
export async function recordStandingEvent(
  address: string,
  contractId: string,
  eventType: StandingEventType,
  detail: Record<string, unknown> = {},
): Promise<StandingEventRow | null> {
  const { rows } = await pool.query<StandingEventRow>(
    `INSERT INTO standing_events (address, contract_id, event_type, detail)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (contract_id, event_type) DO NOTHING
     RETURNING id, address, contract_id, event_type, detail, created_at, FALSE AS appeal_granted`,
    [address, contractId, eventType, JSON.stringify(detail)],
  );
  return rows[0] ?? null;
}

/**
 * Every standing event recorded for `address`, each carrying whether an
 * appeal against it was granted — the one piece of appeal state the
 * engine (engine.ts) needs to know to exclude an event's score effect
 * entirely. A denied or still-pending appeal leaves the event's effect in
 * place; only `granted` does.
 */
export async function listStandingEvents(address: string): Promise<StandingEventRow[]> {
  const { rows } = await pool.query<StandingEventRow>(
    `SELECT se.id, se.address, se.contract_id, se.event_type, se.detail, se.created_at,
            EXISTS (
              SELECT 1 FROM reputation_appeals ra
              WHERE ra.standing_event_id = se.id AND ra.status = 'granted'
            ) AS appeal_granted
       FROM standing_events se
      WHERE se.address = $1
      ORDER BY se.created_at, se.id`,
    [address],
  );
  return rows;
}

function toEngineInput(row: StandingEventRow): StandingEventInput {
  return {
    id: row.id,
    contractId: row.contract_id,
    eventType: row.event_type,
    occurredAt: row.created_at,
    appealGranted: row.appeal_granted,
  };
}

/**
 * Replays every event on record for `address` through the engine and
 * writes the result into `party_standing` -- including `strike_count` and
 * `barred`/`barred_reason`/`barred_at`, which the engine now owns outright
 * once anything has recomputed an address: a granted appeal (db/appeals.ts)
 * excludes its event from the replay (engine.ts's `appealGranted`
 * handling), so recomputing is exactly how a wrongful bar actually lifts,
 * not just a side display. `recordBuyerDefault`/`recordCooperativeForfeiture`
 * still set the v1 bar synchronously on the event's own write (so
 * `requireNotBarred` has an answer before any recompute runs at all), but
 * `applyReputationConsequences` always calls this right after, and from
 * then on every subsequent recompute (including an appeal's) is what
 * actually governs `barred` -- deliberately overwritten outright each time,
 * not incrementally, since the engine is a pure function of the full event
 * set and recomputing is always safe to repeat.
 */
export async function recomputeStanding(address: string, rules = RULES_V1): Promise<ComputedStanding> {
  const events = await listStandingEvents(address);
  const computed = computeStanding(address, events.map(toEngineInput), rules);

  await pool.query(
    `INSERT INTO party_standing (address, score, rules_version, on_time_delivery_count, disputes_won, disputes_lost, cancellations, recomputed_at, strike_count, barred, barred_reason, barred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9, $10, CASE WHEN $9 THEN now() ELSE NULL END)
     ON CONFLICT (address) DO UPDATE SET
       score = EXCLUDED.score,
       rules_version = EXCLUDED.rules_version,
       on_time_delivery_count = EXCLUDED.on_time_delivery_count,
       disputes_won = EXCLUDED.disputes_won,
       disputes_lost = EXCLUDED.disputes_lost,
       cancellations = EXCLUDED.cancellations,
       recomputed_at = now(),
       strike_count = EXCLUDED.strike_count,
       barred = EXCLUDED.barred,
       barred_reason = EXCLUDED.barred_reason,
       barred_at = CASE
         WHEN EXCLUDED.barred AND party_standing.barred THEN party_standing.barred_at
         WHEN EXCLUDED.barred THEN now()
         ELSE NULL
       END`,
    [
      address,
      computed.score,
      computed.rulesVersion,
      computed.onTimeDeliveryCount,
      computed.disputesWon,
      computed.disputesLost,
      computed.cancellations,
      computed.strikeCount,
      computed.barred,
      computed.barredReason,
    ],
  );

  return computed;
}

/** Every address with at least one standing event — what a full recompute (scripts/recompute-reputation.ts) iterates over. */
export async function listAddressesWithEvents(): Promise<string[]> {
  const { rows } = await pool.query<{ address: string }>("SELECT DISTINCT address FROM standing_events ORDER BY address");
  return rows.map((r) => r.address);
}
