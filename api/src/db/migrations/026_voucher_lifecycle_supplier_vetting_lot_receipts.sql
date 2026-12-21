-- Voucher expiry/reversal/return-to-cooperative (#529), voucher programme
-- metrics (#530), supplier onboarding and vetting (#531), and graded lot
-- receipt intake (#532).

-- ---------------------------------------------------------------------------
-- #529: voucher lifecycle, value returned to the cooperative
-- ---------------------------------------------------------------------------

ALTER TABLE voucher_batches
  ADD COLUMN IF NOT EXISTS returned_amount NUMERIC(39, 0) NOT NULL DEFAULT 0
    CHECK (returned_amount >= 0);

ALTER TABLE vouchers
  ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS expired_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reversal_reason TEXT,
  ADD COLUMN IF NOT EXISTS reversed_by TEXT;

CREATE TABLE IF NOT EXISTS voucher_returns (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  voucher_id  UUID NOT NULL UNIQUE REFERENCES vouchers(id),
  batch_id    UUID NOT NULL REFERENCES voucher_batches(id),
  amount      NUMERIC(39, 0) NOT NULL CHECK (amount > 0),
  reason      TEXT NOT NULL CHECK (reason IN ('expired', 'reversed')),
  destination TEXT NOT NULL DEFAULT 'cooperative'
                CHECK (destination IN ('cooperative', 'member_cash')),
  detail      TEXT,
  actor       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS voucher_returns_batch_idx ON voucher_returns(batch_id);
CREATE INDEX IF NOT EXISTS vouchers_expiry_idx ON vouchers(expires_at) WHERE status = 'issued';

-- ---------------------------------------------------------------------------
-- #531: supplier onboarding, document hashes, approval/suspension, and
-- cooperative-level geographical/approved-supplier restrictions.
-- ---------------------------------------------------------------------------

ALTER TABLE voucher_suppliers
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'suspended', 'rejected')),
  ADD COLUMN IF NOT EXISTS region_code TEXT,
  ADD COLUMN IF NOT EXISTS contact_name TEXT,
  ADD COLUMN IF NOT EXISTS contact_phone TEXT,
  ADD COLUMN IF NOT EXISTS stellar_address TEXT,
  ADD COLUMN IF NOT EXISTS review_notes TEXT,
  ADD COLUMN IF NOT EXISTS reviewed_by TEXT,
  ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS suspended_reason TEXT,
  ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;

-- Existing rows were created before vetting existed. They were active, so
-- treat them as already approved and keep their payout address as the
-- checked Stellar address.
UPDATE voucher_suppliers
SET status = 'approved',
    stellar_address = COALESCE(stellar_address, payout_address),
    reviewed_at = COALESCE(reviewed_at, now())
WHERE active = true AND status = 'pending';

CREATE TABLE IF NOT EXISTS supplier_documents (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_id   UUID NOT NULL REFERENCES voucher_suppliers(id) ON DELETE CASCADE,
  document_type TEXT NOT NULL DEFAULT 'other',
  file_name     TEXT NOT NULL,
  media_type    TEXT NOT NULL,
  sha256        TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes    INTEGER NOT NULL CHECK (size_bytes > 0),
  uploaded_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (supplier_id, sha256, file_name)
);

CREATE INDEX IF NOT EXISTS supplier_documents_supplier_idx ON supplier_documents(supplier_id);

CREATE TABLE IF NOT EXISTS cooperative_supplier_policies (
  cooperative_address TEXT PRIMARY KEY,
  restrict_to_region  BOOLEAN NOT NULL DEFAULT false,
  region_code         TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cooperative_allowed_suppliers (
  cooperative_address TEXT NOT NULL,
  supplier_id         UUID NOT NULL REFERENCES voucher_suppliers(id) ON DELETE CASCADE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (cooperative_address, supplier_id)
);

CREATE INDEX IF NOT EXISTS voucher_suppliers_status_region_idx
  ON voucher_suppliers(status, region_code);

-- ---------------------------------------------------------------------------
-- #532: graded lot receipt lifecycle and chain-event mirroring.
-- ---------------------------------------------------------------------------

ALTER TABLE warehouse_lots
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'confirmed', 'void')),
  ADD COLUMN IF NOT EXISTS receipt_id TEXT UNIQUE,
  ADD COLUMN IF NOT EXISTS amended_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS confirmed_by TEXT,
  ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS void_reason TEXT,
  ADD COLUMN IF NOT EXISTS chain_state TEXT NOT NULL DEFAULT 'unregistered'
    CHECK (chain_state IN ('unregistered', 'register_pending', 'registered', 'amended', 'confirmed', 'voided', 'failed')),
  ADD COLUMN IF NOT EXISTS chain_tx_hash TEXT,
  ADD COLUMN IF NOT EXISTS chain_receipt_id TEXT,
  ADD COLUMN IF NOT EXISTS chain_updated_at TIMESTAMPTZ;

UPDATE warehouse_lots SET receipt_id = id WHERE receipt_id IS NULL;

CREATE TABLE IF NOT EXISTS lot_chain_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lot_id      TEXT NOT NULL,
  event_type  TEXT NOT NULL CHECK (event_type IN ('registered', 'amended', 'confirmed', 'voided')),
  tx_hash     TEXT CHECK (tx_hash IS NULL OR tx_hash ~ '^[0-9a-f]{64}$'),
  receipt_id  TEXT,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS lot_chain_events_unique_idx
  ON lot_chain_events(lot_id, event_type, COALESCE(tx_hash, ''));

-- Cache the commitment's grade table so lot intake can validate a grade
-- index without a network read on every request (falls back to the chain
-- for commitments cached before this migration).
ALTER TABLE commitments
  ADD COLUMN IF NOT EXISTS grade_price_bps JSONB,
  ADD COLUMN IF NOT EXISTS contracted_quantity INTEGER;

-- Pending transaction side effects for lot registration mirroring (#532).
ALTER TABLE pending_submissions
  ADD COLUMN IF NOT EXISTS lot_id TEXT,
  ADD COLUMN IF NOT EXISTS lot_chain_event_type TEXT;
