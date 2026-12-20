import { pool } from "./pool.js";
import { recomputeStanding } from "./reputation.js";

/**
 * Appeals process for reputation strikes (#570): a cooperative (or buyer)
 * contests one specific `standing_events` row — "this forfeiture was
 * flood, not bad faith" — with evidence, and a reviewer grants or denies
 * it. Every appeal and decision is itself an audit row, visible on the
 * address's profile (profile.ts), per the issue's own acceptance
 * criterion.
 */

export interface AppealRow {
  id: string;
  standing_event_id: number;
  address: string;
  evidence_note: string;
  evidence_url: string | null;
  status: "pending" | "granted" | "denied";
  reviewer: string | null;
  decision_reason: string | null;
  decided_at: string | null;
  created_at: string;
}

export class AppealError extends Error {
  constructor(
    message: string,
    public readonly code: "EVENT_NOT_FOUND" | "NOT_OWNER" | "ALREADY_DECIDED" | "ALREADY_PENDING",
  ) {
    super(message);
    this.name = "AppealError";
  }
}

/**
 * Submits an appeal against `standingEventId`. The event must belong to
 * `address` — an address can only contest its own strikes — and must not
 * already have a pending appeal (the unique partial index on
 * `reputation_appeals` is the real enforcement; this is the friendly
 * pre-check).
 */
export async function submitAppeal(input: {
  address: string;
  standingEventId: number;
  evidenceNote: string;
  evidenceUrl?: string | null;
}): Promise<AppealRow> {
  const { rows: eventRows } = await pool.query<{ address: string }>(
    "SELECT address FROM standing_events WHERE id = $1",
    [input.standingEventId],
  );
  const event = eventRows[0];
  if (!event) throw new AppealError(`no standing event ${input.standingEventId}`, "EVENT_NOT_FOUND");
  if (event.address !== input.address) {
    throw new AppealError(`standing event ${input.standingEventId} does not belong to ${input.address}`, "NOT_OWNER");
  }

  try {
    const { rows } = await pool.query<AppealRow>(
      `INSERT INTO reputation_appeals (standing_event_id, address, evidence_note, evidence_url)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [input.standingEventId, input.address, input.evidenceNote, input.evidenceUrl ?? null],
    );
    return rows[0]!;
  } catch (err) {
    // Postgres unique_violation on the partial index (one pending appeal per event).
    if (err && typeof err === "object" && "code" in err && err.code === "23505") {
      throw new AppealError(`standing event ${input.standingEventId} already has a pending appeal`, "ALREADY_PENDING");
    }
    throw err;
  }
}

export async function getAppeal(id: string): Promise<AppealRow | null> {
  const { rows } = await pool.query<AppealRow>("SELECT * FROM reputation_appeals WHERE id = $1", [id]);
  return rows[0] ?? null;
}

export async function listAppealsForAddress(address: string): Promise<AppealRow[]> {
  const { rows } = await pool.query<AppealRow>(
    "SELECT * FROM reputation_appeals WHERE address = $1 ORDER BY created_at DESC",
    [address],
  );
  return rows;
}

/**
 * A reviewer's decision. Granting re-triggers `recomputeStanding` for the
 * address: the engine excludes a granted event's score effect entirely
 * (engine.ts's `appealGranted` handling), so the address's score, strike
 * count and bar status are all re-derived from the remaining events in one
 * pass — there's no separate "undo the bar" step to get wrong.
 */
export async function decideAppeal(
  id: string,
  decision: { granted: boolean; reviewer: string; reason: string },
): Promise<AppealRow> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: existingRows } = await client.query<AppealRow>(
      "SELECT * FROM reputation_appeals WHERE id = $1 FOR UPDATE",
      [id],
    );
    const existing = existingRows[0];
    if (!existing) throw new AppealError(`no appeal ${id}`, "EVENT_NOT_FOUND");
    if (existing.status !== "pending") {
      throw new AppealError(`appeal ${id} was already ${existing.status}`, "ALREADY_DECIDED");
    }

    const { rows } = await client.query<AppealRow>(
      `UPDATE reputation_appeals
          SET status = $2, reviewer = $3, decision_reason = $4, decided_at = now()
        WHERE id = $1
        RETURNING *`,
      [id, decision.granted ? "granted" : "denied", decision.reviewer, decision.reason],
    );
    await client.query("COMMIT");
    const decided = rows[0]!;
    if (decision.granted) await recomputeStanding(decided.address);
    return decided;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}
