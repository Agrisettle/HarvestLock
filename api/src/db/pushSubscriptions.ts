import { pool } from "./pool.js";
import {
  normalizePreferences,
  type PushPreferences,
  type PushStore,
  type PushSubscriptionRecord,
} from "../push.js";

export async function upsertPushSubscription(subscription: PushSubscriptionRecord): Promise<void> {
  await pool.query(
    `INSERT INTO push_subscriptions (party, endpoint, p256dh, auth)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (party, endpoint)
     DO UPDATE SET p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
    [subscription.party, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth],
  );
}

export async function deletePushSubscription(party: string, endpoint: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    "DELETE FROM push_subscriptions WHERE party = $1 AND endpoint = $2",
    [party, endpoint],
  );
  return (rowCount ?? 0) > 0;
}

export async function listPushSubscriptions(party: string): Promise<PushSubscriptionRecord[]> {
  const { rows } = await pool.query<{ party: string; endpoint: string; p256dh: string; auth: string }>(
    "SELECT party, endpoint, p256dh, auth FROM push_subscriptions WHERE party = $1 ORDER BY created_at",
    [party],
  );
  return rows.map((r) => ({ party: r.party, endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } }));
}

export async function getPushPreferences(party: string): Promise<PushPreferences> {
  const { rows } = await pool.query<{ preferences: Partial<PushPreferences> }>(
    "SELECT preferences FROM push_preferences WHERE party = $1",
    [party],
  );
  return normalizePreferences(rows[0]?.preferences);
}

export async function upsertPushPreferences(party: string, preferences: Partial<PushPreferences>): Promise<PushPreferences> {
  const normalized = normalizePreferences(preferences);
  await pool.query(
    `INSERT INTO push_preferences (party, preferences)
     VALUES ($1, $2::jsonb)
     ON CONFLICT (party)
     DO UPDATE SET preferences = EXCLUDED.preferences, updated_at = now()`,
    [party, JSON.stringify(normalized)],
  );
  return normalized;
}

/** Production PushStore used by the push dispatcher. */
export const dbPushStore: PushStore = {
  listSubscriptions: listPushSubscriptions,
  getPreferences: getPushPreferences,
  deleteSubscription: deletePushSubscription,
};
