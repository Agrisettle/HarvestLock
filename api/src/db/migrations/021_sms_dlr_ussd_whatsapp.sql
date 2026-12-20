-- Four Stellar Wave notification issues, one migration since they all
-- touch the same two tables (allocation_members, sms_messages):
--   #546 real SMS delivery receipts
--   #547 USSD menu (needs a PIN gate so a borrowed/returned handset can't
--        read someone else's share)
--   #548 WhatsApp as an alternate channel, with SMS fallback
--   #551 a verification hint on the entitlement SMS (the short code
--        members dial to check their share is the same one #547 answers)

-- #551: a new event, not a status transition -- see notifications.ts'
-- queueAllocationRecordedMessage. Added to the same CHECK as the
-- original six (008_sms_notifications.sql).
ALTER TABLE sms_events DROP CONSTRAINT sms_events_event_key_check;
ALTER TABLE sms_events ADD CONSTRAINT sms_events_event_key_check
  CHECK (event_key IN (
    'advance_released', 'checkpoint_marked', 'delivery_confirmed',
    'dispute_flagged', 'dispute_resolved', 'settlement_complete',
    'allocation_recorded'));

-- #546: delivery receipts move a sent message to 'delivered' or
-- 'dlr_failed' (carrier-reported, distinct from 'failed' -- a gateway
-- rejection we saw ourselves). delivered_at mirrors sent_at's pattern.
ALTER TABLE sms_messages DROP CONSTRAINT sms_messages_status_check;
ALTER TABLE sms_messages ADD CONSTRAINT sms_messages_status_check
  CHECK (status IN ('pending', 'sending', 'sent', 'delivered', 'dlr_failed', 'failed', 'skipped'));
ALTER TABLE sms_messages ADD COLUMN delivered_at TIMESTAMPTZ;
-- Carrier-reported failure detail, kept separate from last_error (our own
-- send-time error) so one doesn't overwrite the other's diagnostic value.
ALTER TABLE sms_messages ADD COLUMN dlr_detail TEXT;

-- Same replay-protection shape as sdp_webhook_events (017): every
-- delivery-receipt event id is stored once, so a gateway's at-least-once
-- webhook retries never apply the same status twice.
CREATE TABLE sms_webhook_events (
  event_id    TEXT PRIMARY KEY,
  provider    TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  outcome     TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX sms_messages_provider_message_idx ON sms_messages (provider_message_id) WHERE provider_message_id IS NOT NULL;

-- #548: per-member channel preference. SMS stays the default -- every
-- member already has a phone number, not every member has WhatsApp --
-- and notifications.ts falls back to SMS whenever the WhatsApp send
-- itself fails, so this column only ever changes which channel is tried
-- first.
ALTER TABLE allocation_members ADD COLUMN channel TEXT NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms', 'whatsapp'));

-- #547: a 4-digit PIN, generated and sent once alongside the first
-- entitlement SMS (see notifications.ts), hashed the same way the rest of
-- this table hashes identity (HMAC-SHA256, see src/ussd/session.ts) so
-- the plaintext PIN exists only in that one SMS, never at rest. Nulled by
-- the same NDPA erasure path that nulls phone_number.
ALTER TABLE allocation_members ADD COLUMN ussd_pin_hash TEXT;
ALTER TABLE allocation_members ADD COLUMN ussd_pin_salt TEXT;

-- One row per in-progress USSD dialogue. Keyed by the provider's own
-- session id (opaque, provider-scoped, not a phone number). Short-lived
-- on purpose: a session a member abandons mid-menu is useless to anyone
-- after it expires, so nothing here needs NDPA erasure of its own.
CREATE TABLE ussd_sessions (
  session_id     TEXT PRIMARY KEY,
  -- Set once the PIN is verified; null until then. Points at the specific
  -- allocation_members row the PIN matched, so every subsequent menu
  -- choice in this session reads that member's own records only.
  member_id      UUID REFERENCES allocation_members(id),
  pin_attempts   INTEGER NOT NULL DEFAULT 0,
  language       TEXT CHECK (language IN ('en', 'yo', 'ha', 'ig')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ussd_sessions_created_idx ON ussd_sessions (created_at);
