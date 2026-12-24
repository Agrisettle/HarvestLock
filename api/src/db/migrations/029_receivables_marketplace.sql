CREATE TABLE receivable_listings (
  contract_id TEXT PRIMARY KEY,
  cooperative_address TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX receivable_listings_enabled_idx
  ON receivable_listings (enabled, updated_at DESC);

CREATE TABLE receivable_offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id TEXT NOT NULL,
  lender_address TEXT NOT NULL,
  principal_amount NUMERIC(39, 0) NOT NULL CHECK (principal_amount > 0),
  rate_bps INTEGER NOT NULL CHECK (rate_bps BETWEEN 1 AND 10000),
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'awaiting_cooperative_signature', 'awaiting_lender_signature',
                      'funding_pending', 'funded', 'repaid', 'withdrawn')),
  accepted_by TEXT,
  accepted_amount NUMERIC(39, 0),
  repayment_cap NUMERIC(39, 0),
  acceptance_operations JSONB,
  acceptance_soroban_data_xdr TEXT,
  cooperative_auth_entry_xdr TEXT,
  signed_cooperative_auth_entry_xdr TEXT,
  unsigned_transaction_xdr TEXT,
  transaction_hash TEXT,
  acceptance_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX receivable_offers_contract_status_idx
  ON receivable_offers (contract_id, status, created_at DESC);
CREATE INDEX receivable_offers_lender_idx
  ON receivable_offers (lender_address, created_at DESC);

CREATE UNIQUE INDEX receivable_offers_one_active_assignment_idx
  ON receivable_offers (contract_id)
  WHERE status IN ('awaiting_cooperative_signature', 'awaiting_lender_signature',
                   'funding_pending', 'funded');
