-- Withholding tax records for buyer split payments (#618).
CREATE TABLE IF NOT EXISTS withholding_remittances (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id          TEXT NOT NULL,
  buyer_address        TEXT NOT NULL,
  cooperative_address  TEXT NOT NULL,
  member_address       TEXT,
  payment_stage        TEXT NOT NULL,
  gross_amount         BIGINT NOT NULL CHECK (gross_amount >= 0),
  withholding_bps      INTEGER NOT NULL CHECK (withholding_bps >= 0 AND withholding_bps <= 10000),
  withholding_amount   BIGINT NOT NULL CHECK (withholding_amount >= 0),
  net_amount           BIGINT NOT NULL CHECK (net_amount >= 0),
  remittance_reference TEXT NOT NULL,
  paid_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS withholding_remittances_buyer_idx
  ON withholding_remittances (buyer_address, paid_at DESC);
