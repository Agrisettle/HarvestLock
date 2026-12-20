import { createHash, randomBytes } from "node:crypto";
import { pool } from "./pool.js";

/** Max live feeds per party, so the create route cannot be used to fill the table. */
export const MAX_ACTIVE_FEEDS_PER_PARTY = 5;

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** 32 random bytes, base64url (43 chars). Returned once; only its hash is stored. */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

const CANCELLED_RETENTION_SECS = 30 * 24 * 60 * 60;

export class FeedLimitError extends Error {}

export async function createFeed(party: string): Promise<string> {
  const { rows } = await pool.query<{ n: string }>(
    "SELECT count(*) AS n FROM calendar_feeds WHERE party = $1 AND revoked_at IS NULL",
    [party],
  );
  if (Number(rows[0]?.n ?? 0) >= MAX_ACTIVE_FEEDS_PER_PARTY) {
    throw new FeedLimitError(`at most ${MAX_ACTIVE_FEEDS_PER_PARTY} active calendar feeds per party; revoke one first`);
  }
  const token = newToken();
  await pool.query("INSERT INTO calendar_feeds (party, token_hash) VALUES ($1, $2)", [party, hashToken(token)]);
  return token;
}

export interface FeedRow {
  id: string;
  party: string;
}

export async function findActiveFeed(token: string): Promise<FeedRow | null> {
  const { rows } = await pool.query<FeedRow>(
    "SELECT id, party FROM calendar_feeds WHERE token_hash = $1 AND revoked_at IS NULL",
    [hashToken(token)],
  );
  return rows[0] ?? null;
}

/** Returns true if an active feed was revoked. */
export async function revokeFeed(token: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    "UPDATE calendar_feeds SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL",
    [hashToken(token)],
  );
  return (rowCount ?? 0) > 0;
}

export interface WantedEvent {
  uid: string;
  start: number;
  summary: string;
  description: string;
}
export interface StoredEvent extends WantedEvent {
  sequence: number;
  stamp: number;
  cancelled: boolean;
}

/**
 * Reconciles the current deadlines with what this feed published before.
 * A moved deadline bumps SEQUENCE and the stamp; an event that is no longer
 * wanted (settled, claimed, funded) is published once more as CANCELLED so
 * calendars remove it instead of leaving a stale reminder.
 */
export async function syncFeedEvents(feedId: string, wanted: WantedEvent[]): Promise<StoredEvent[]> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(608, hashtext($1))", [feedId]);
    const { rows } = await client.query<{
      uid: string;
      dtstart: string;
      sequence: number;
      cancelled: boolean;
      changed: string;
    }>("SELECT uid, dtstart, sequence, cancelled, extract(epoch FROM changed_at)::bigint AS changed FROM calendar_feed_events WHERE feed_id = $1", [feedId]);
    const known = new Map(rows.map((r) => [r.uid, r]));
    const out: StoredEvent[] = [];
    const wantedUids = new Set<string>();

    for (const w of wanted) {
      wantedUids.add(w.uid);
      const prev = known.get(w.uid);
      if (!prev) {
        await client.query("INSERT INTO calendar_feed_events (feed_id, uid, dtstart) VALUES ($1, $2, $3)", [feedId, w.uid, w.start]);
        out.push({ ...w, sequence: 0, stamp: Math.floor(Date.now() / 1000), cancelled: false });
      } else if (Number(prev.dtstart) !== w.start || prev.cancelled) {
        const seq = prev.sequence + 1;
        await client.query(
          "UPDATE calendar_feed_events SET dtstart = $3, sequence = $4, cancelled = false, changed_at = now() WHERE feed_id = $1 AND uid = $2",
          [feedId, w.uid, w.start, seq],
        );
        out.push({ ...w, sequence: seq, stamp: Math.floor(Date.now() / 1000), cancelled: false });
      } else {
        out.push({ ...w, sequence: prev.sequence, stamp: Number(prev.changed), cancelled: false });
      }
    }

    for (const prev of rows) {
      if (wantedUids.has(prev.uid)) continue;
      const changedSecs = Number(prev.changed);
      const cancelledNote = {
        uid: prev.uid,
        start: Number(prev.dtstart),
        summary: "Deadline no longer applies",
        description: "This HarvestLock deadline has been resolved or removed.",
        cancelled: true,
      };
      if (prev.cancelled) {
        // Keep telling clients for 30 days so one that polled late still removes it.
        if (Date.now() / 1000 - changedSecs < CANCELLED_RETENTION_SECS) {
          out.push({ ...cancelledNote, sequence: prev.sequence, stamp: changedSecs });
        }
        continue;
      }
      const seq = prev.sequence + 1;
      await client.query(
        "UPDATE calendar_feed_events SET sequence = $3, cancelled = true, changed_at = now() WHERE feed_id = $1 AND uid = $2",
        [feedId, prev.uid, seq],
      );
      out.push({ ...cancelledNote, sequence: seq, stamp: Math.floor(Date.now() / 1000) });
    }
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
