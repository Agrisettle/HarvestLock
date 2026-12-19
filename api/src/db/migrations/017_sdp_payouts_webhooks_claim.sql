-- SDP payouts, webhook replay protection and member claim invites (#517-#520).
--
-- Phone numbers stay only on allocation_members. These tables use member_id or
-- payout_id, never a phone number, so NDPA erasure keeps working.

-- One settlement batch per commitment tranche. The UNIQUE constraint is the
-- idempotency gate: a settlement replay finds the existing row and creates no
-- second batch or payout.
CREATE TABLE payout_batches (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id   TEXT NOT NULL,
  tranche       TEXT NOT NULL CHECK (tranche IN ('advance1', 'advance2', 'remainder')),
  total_amount  NUMERIC(39,0) NOT NULL CHECK (total_amount > 0),
  status        TEXT NOT NULL DEFAULT 'pending_approval'
                  CHECK (status IN ('pending_approval', 'approved', 'rejected')),
  approved_by   TEXT,
  approved_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (contract_id, tranche)
);

ALTER TABLE payouts ADD COLUMN batch_id UUID REFERENCES payout_batches(id);
ALTER TABLE payouts ADD COLUMN provider_tx_hash TEXT;

CREATE INDEX payouts_batch_idx ON payouts(batch_id);

-- Maps HarvestLock's idempotency key (payout id + attempt) to SDP's
-- disbursement id. A replayed send returns the recorded id instead of creating
-- another disbursement.
CREATE TABLE sdp_disbursements (
  idempotency_key TEXT PRIMARY KEY,
  payout_id       UUID REFERENCES payouts(id) ON DELETE SET NULL,
  contract_id     TEXT NOT NULL,
  external_id     TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL DEFAULT 'DRAFT',
  last_event_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX sdp_disbursements_contract_idx ON sdp_disbursements(contract_id);

-- Every accepted webhook event id is stored once. A replay of the same event
-- is answered as a duplicate without applying it twice.
CREATE TABLE sdp_webhook_events (
  event_id    TEXT PRIMARY KEY,
  event_type  TEXT,
  external_id TEXT,
  outcome     TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A member claim token links an SMS invite to one payout. No phone number is
-- copied here; the token itself is the bearer secret.
CREATE TABLE payout_invites (
  token      TEXT PRIMARY KEY,
  payout_id  UUID NOT NULL UNIQUE REFERENCES payouts(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  choice     TEXT CHECK (choice IN ('cash_out', 'keep')),
  chosen_at  TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
