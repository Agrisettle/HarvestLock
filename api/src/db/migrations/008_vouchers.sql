CREATE TABLE voucher_suppliers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  payout_address TEXT,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE voucher_elections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id TEXT NOT NULL,
  tranche INTEGER NOT NULL CHECK (tranche IN (1, 2)),
  voucher_bps INTEGER NOT NULL CHECK (voucher_bps BETWEEN 0 AND 10000),
  category_splits JSONB NOT NULL DEFAULT '[]'::jsonb,
  locked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (contract_id, tranche)
);

CREATE TABLE voucher_election_changes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  election_id UUID NOT NULL REFERENCES voucher_elections(id) ON DELETE CASCADE,
  voucher_bps INTEGER NOT NULL CHECK (voucher_bps BETWEEN 0 AND 10000),
  category_splits JSONB NOT NULL,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE voucher_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id TEXT NOT NULL,
  tranche INTEGER NOT NULL CHECK (tranche IN (1, 2)),
  total_amount NUMERIC(39, 0) NOT NULL CHECK (total_amount >= 0),
  released_amount NUMERIC(39, 0) NOT NULL CHECK (released_amount >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (contract_id, tranche)
);

CREATE TABLE vouchers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL REFERENCES voucher_batches(id) ON DELETE CASCADE,
  member_hash TEXT,
  code_hash TEXT NOT NULL UNIQUE,
  value NUMERIC(39, 0) NOT NULL CHECK (value > 0),
  category TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'issued'
    CHECK (status IN ('issued', 'redeemed', 'expired', 'void')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE voucher_redemptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  voucher_id UUID NOT NULL UNIQUE REFERENCES vouchers(id),
  supplier_id UUID NOT NULL REFERENCES voucher_suppliers(id),
  goods_description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'redeemed'
    CHECK (status IN ('redeemed', 'paid', 'conflict')),
  redeemed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  tx_hash TEXT CHECK (tx_hash IS NULL OR tx_hash ~ '^[0-9a-f]{64}$'),
  paid_at TIMESTAMPTZ
);

CREATE TABLE supplier_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_id UUID NOT NULL REFERENCES voucher_suppliers(id),
  amount NUMERIC(39, 0) NOT NULL CHECK (amount > 0),
  redemption_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  tx_hash TEXT CHECK (tx_hash IS NULL OR tx_hash ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'paid', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX voucher_redemptions_voucher_idx ON voucher_redemptions(voucher_id);
CREATE INDEX voucher_suppliers_category_idx ON voucher_suppliers(category);
CREATE INDEX vouchers_batch_idx ON vouchers(batch_id);
CREATE INDEX voucher_redemptions_supplier_idx ON voucher_redemptions(supplier_id);

CREATE OR REPLACE FUNCTION check_voucher_batch_total() RETURNS TRIGGER AS $$
DECLARE
  batch_total NUMERIC(39, 0);
  issued_total NUMERIC(39, 0);
BEGIN
  SELECT released_amount INTO batch_total
  FROM voucher_batches WHERE id = NEW.batch_id;
  IF batch_total IS NULL THEN
    RAISE EXCEPTION 'voucher batch does not exist';
  END IF;

  SELECT COALESCE(SUM(value), 0) INTO issued_total
  FROM vouchers WHERE batch_id = NEW.batch_id;
  issued_total := issued_total + NEW.value;
  IF issued_total > batch_total THEN
    RAISE EXCEPTION 'voucher value exceeds released tranche';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER voucher_batch_total_check
  BEFORE INSERT ON vouchers
  FOR EACH ROW EXECUTE FUNCTION check_voucher_batch_total();

ALTER TABLE pending_submissions
  ADD COLUMN IF NOT EXISTS supplier_payment_id UUID,
  ADD COLUMN IF NOT EXISTS voucher_redemption_ids JSONB;
