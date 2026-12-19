-- Member payouts (#521-#524). No phone number lives in these tables: it stays on
-- allocation_members, so NDPA erasure still covers it.
CREATE TABLE payouts (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id   TEXT NOT NULL,
  member_id     UUID NOT NULL REFERENCES allocation_members(id),
  tranche       TEXT NOT NULL CHECK (tranche IN ('advance1', 'advance2', 'remainder')),
  amount        NUMERIC(39,0) NOT NULL CHECK (amount > 0),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN
                  ('pending', 'paid', 'failed', 'unclaimed', 'reissued', 'returned', 'paid_cash')),
  -- Counts definitive provider failures and reissues. Part of the idempotency
  -- key, so an unanswered send is retried under the same key.
  attempts      INTEGER NOT NULL DEFAULT 0,
  external_id   TEXT,
  last_error    TEXT,
  next_retry_at TIMESTAMPTZ,
  reminded_at   TIMESTAMPTZ,
  escalated_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (contract_id, member_id, tranche)
);

CREATE TABLE payout_transitions (
  id          BIGSERIAL PRIMARY KEY,
  payout_id   UUID NOT NULL REFERENCES payouts(id),
  from_status TEXT,
  to_status   TEXT NOT NULL,
  actor       TEXT NOT NULL,
  reason      TEXT,
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- What the sandbox "provider" believes. Unused unless SDP_MODE=sandbox.
CREATE TABLE sandbox_payments (
  external_id     TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  contract_id     TEXT NOT NULL,
  amount          NUMERIC(39,0) NOT NULL,
  outcome         TEXT NOT NULL,
  ready_at        TIMESTAMPTZ NOT NULL,
  cancelled       BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE reconciliation_reports (
  contract_id TEXT NOT NULL,
  day         DATE NOT NULL,
  report      JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (contract_id, day)
);

-- A corrected number for delivery only: member_hash on chain was computed from
-- the original phone_number, which therefore stays as it was.
ALTER TABLE allocation_members ADD COLUMN payout_phone TEXT;
