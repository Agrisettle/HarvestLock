-- Issue #621: over-delivery offers for buyers.
-- One row per surplus offer a cooperative makes after delivering above the
-- contracted quantity. The buyer may accept (build the on-chain top-up) or
-- decline before expires_at; expired offers can never be accepted.

CREATE TABLE over_delivery_offers (
  id            UUID PRIMARY KEY,
  contract_id   TEXT NOT NULL,
  quantity      INTEGER NOT NULL CHECK (quantity > 0),
  unit_price    NUMERIC(78, 0) NOT NULL CHECK (unit_price > 0),
  total_amount  NUMERIC(78, 0) NOT NULL CHECK (total_amount > 0),
  offered_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'accepted', 'declined', 'expired')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX over_delivery_offers_contract_idx
  ON over_delivery_offers (contract_id, offered_at DESC);

-- Issue #624: Web Push subscriptions and per-party notification preferences.
-- Endpoints and browser keys are a capability to deliver a notification, so
-- they are deleted on unsubscribe and never exposed by a read endpoint.

CREATE TABLE push_subscriptions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  party       TEXT NOT NULL,
  endpoint    TEXT NOT NULL,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (party, endpoint)
);

CREATE INDEX push_subscriptions_party_idx ON push_subscriptions (party);

CREATE TABLE push_preferences (
  party        TEXT PRIMARY KEY,
  preferences  JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
