-- Issues #541-#544: commitment event log, signed outbound webhooks, and
-- the deadline-reminder scheduler. These share one event store: the
-- indexer/backfill write it, SSE streams it, webhooks fan out from it,
-- and every new event recalculates the deadline schedule (#544).
--
-- commitment_events is APPEND-ONLY. `id` is a global IDENTITY sequence:
-- it is the SSE event id and the Last-Event-ID resume cursor (#541), so
-- it must never be reused or rewound. Exactly-once is by constraint,
-- the same rule sms_events (008) and standing_events (002/006) use:
--   * RPC events: UNIQUE (contract_id, rpc_event_id) -- the RPC event
--     id is ledger-scoped and stable, so re-indexing never duplicates.
--   * Snapshot events (#543 backfill): at most one per contract.
-- Observed events (status transitions the API itself saw on a chain
-- read) have no RPC id; their dedupe is the per-contract advisory lock
-- plus a last-status check in src/events/store.ts.

CREATE TABLE commitment_events (
  id                    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  contract_id           TEXT NOT NULL,
  buyer_address         TEXT,
  cooperative_address   TEXT,
  warehouse_address     TEXT,
  event_type            TEXT NOT NULL,
  source                TEXT NOT NULL CHECK (source IN ('rpc', 'observed', 'snapshot')),
  rpc_event_id          TEXT,
  ledger_sequence       BIGINT,
  tx_hash               TEXT,
  status_from           TEXT,
  status_to             TEXT,
  payload               JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX commitment_events_rpc_unique
  ON commitment_events (contract_id, rpc_event_id) WHERE rpc_event_id IS NOT NULL;
CREATE UNIQUE INDEX commitment_events_snapshot_unique
  ON commitment_events (contract_id) WHERE event_type = 'snapshot';
CREATE INDEX commitment_events_contract_idx ON commitment_events (contract_id, id);
CREATE INDEX commitment_events_buyer_idx ON commitment_events (buyer_address, id);
CREATE INDEX commitment_events_cooperative_idx ON commitment_events (cooperative_address, id);
CREATE INDEX commitment_events_warehouse_idx ON commitment_events (warehouse_address, id);

-- #542 outbound webhooks for integrators. The secret is stored in
-- plaintext because HMAC signing needs it at send time; it is returned
-- exactly once (at creation) and never by any read route. Operators
-- with DB read access can therefore sign as a subscription -- the same
-- trust boundary the calendar-feed tokens already assume.
CREATE TABLE webhook_subscriptions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation  TEXT NOT NULL,
  url           TEXT NOT NULL,
  events        TEXT[] NOT NULL DEFAULT ARRAY['*'],
  secret        TEXT NOT NULL,
  active        BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX webhook_subscriptions_org_idx ON webhook_subscriptions (organisation);

CREATE TABLE webhook_deliveries (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id     UUID NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
  commitment_event_id BIGINT REFERENCES commitment_events(id),
  event_type          TEXT NOT NULL,
  payload             JSONB NOT NULL,
  status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'sending', 'delivered', 'dead')),
  attempts            INTEGER NOT NULL DEFAULT 0,
  max_attempts        INTEGER NOT NULL DEFAULT 5,
  next_attempt_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error          TEXT,
  last_status_code    INTEGER,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_attempt_at)
  WHERE status IN ('pending', 'sending');
CREATE INDEX webhook_deliveries_dead_idx ON webhook_deliveries (status) WHERE status = 'dead';

-- #544 deadline reminders. One row per (recipient, channel, reminder)
-- per concrete deadline instant; the UNIQUE key is the "never sent
-- twice" guarantee -- recomputation inserts with ON CONFLICT DO
-- NOTHING and dispatch claims rows exactly like sms_messages (008).
-- `deadline_at` is part of the key: if a window moves, that is a new
-- deadline with its own reminders, and the moved-from rows are
-- superseded by recomputation instead of being sent.
CREATE TABLE deadline_reminders (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id     TEXT NOT NULL,
  deadline_kind   TEXT NOT NULL,
  deadline_at     TIMESTAMPTZ NOT NULL,
  send_at         TIMESTAMPTZ NOT NULL,
  recipient       TEXT NOT NULL,
  channel         TEXT NOT NULL CHECK (channel IN ('sms', 'email')),
  reminder_kind   TEXT NOT NULL CHECK (reminder_kind IN ('t-7d', 't-1d', 'at-close', 'window-open')),
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'sending', 'sent', 'failed', 'skipped', 'superseded')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  claimed_at      TIMESTAMPTZ,
  sent_at         TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (contract_id, deadline_kind, deadline_at, recipient, channel, reminder_kind)
);
CREATE INDEX deadline_reminders_due_idx ON deadline_reminders (send_at)
  WHERE status IN ('pending', 'sending');
CREATE INDEX deadline_reminders_contract_idx ON deadline_reminders (contract_id);

-- Where a party can actually be reached (#544). There is no identity
-- layer yet (docs/identity-session-model.md), so a party registers
-- their own SMS number / email here with a wallet signature over the
-- exact values (see src/deadlineRoutes.ts). Erasure is a DELETE of
-- this row; dispatch re-reads the contact at send time, so an erased
-- contact is never used for a queued reminder (the sms_messages rule).
CREATE TABLE party_contacts (
  address     TEXT PRIMARY KEY,
  email       TEXT,
  phone       TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (email IS NOT NULL OR phone IS NOT NULL)
);
