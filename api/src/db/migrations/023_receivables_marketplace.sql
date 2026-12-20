-- Receivables marketplace for lender-financed cooperative advances (#626).
-- Cooperatives opt eligible locked commitments into the marketplace; vetted
-- lenders submit advance offers (amount + discount rate in bps); accepting an
-- offer builds an on-chain receivable assignment; settlement events track
-- repayment idempotently.

CREATE TABLE IF NOT EXISTS receivable_listings (
  id                   TEXT PRIMARY KEY,
  contract_id          TEXT NOT NULL UNIQUE,
  cooperative_address  TEXT NOT NULL,
  buyer_address        TEXT NOT NULL,
  total_amount         TEXT NOT NULL,
  max_advance_amount   TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'listed'
                       CHECK (status IN ('listed', 'assigned', 'repaid', 'withdrawn')),
  assigned_offer_id    TEXT,
  assignment_tx_hash   TEXT,
  repaid_amount        TEXT NOT NULL DEFAULT '0',
  repayment_tx_hash    TEXT,
  opted_in_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  assigned_at          TIMESTAMPTZ,
  repaid_at            TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS receivable_offers (
  id                 TEXT PRIMARY KEY,
  listing_id         TEXT NOT NULL REFERENCES receivable_listings(id) ON DELETE CASCADE,
  contract_id        TEXT NOT NULL,
  lender_address     TEXT NOT NULL,
  advance_amount     TEXT NOT NULL,
  discount_rate_bps  INTEGER NOT NULL CHECK (discount_rate_bps >= 0 AND discount_rate_bps <= 5000),
  repayment_amount   TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'open'
                     CHECK (status IN ('open', 'accepted', 'rejected', 'withdrawn', 'repaid')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_at        TIMESTAMPTZ,
  repaid_at          TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_receivable_offers_listing
  ON receivable_offers (listing_id, status);

CREATE INDEX IF NOT EXISTS idx_receivable_offers_lender
  ON receivable_offers (lender_address, status);
