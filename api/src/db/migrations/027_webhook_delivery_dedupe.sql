-- Issue #542 follow-up: one delivery row per (subscription, event).
-- A process-local publish plus its pg_notify echo, or a retried
-- notification handler, must not enqueue the same event twice for the
-- same subscription. Remove any duplicates already present (keeping the
-- earliest row) before adding the partial unique index that makes the
-- INSERT ON CONFLICT in src/webhooks/webhooks.ts idempotent.

DELETE FROM webhook_deliveries a
 USING webhook_deliveries b
 WHERE a.subscription_id = b.subscription_id
   AND a.commitment_event_id = b.commitment_event_id
   AND a.commitment_event_id IS NOT NULL
   AND (a.created_at > b.created_at
        OR (a.created_at = b.created_at AND a.id > b.id));

CREATE UNIQUE INDEX webhook_deliveries_subscription_event_unique
  ON webhook_deliveries (subscription_id, commitment_event_id)
  WHERE commitment_event_id IS NOT NULL;
