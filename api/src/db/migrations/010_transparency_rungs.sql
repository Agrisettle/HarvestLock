-- Transparency Ladder Rung 2 & Rung 3 support (#602, #603):
--   - Rung 1 (default): lump-sum settlement to cooperative wallet; allocation ledger is transparency-only.
--   - Rung 2 (opt-in direct payouts): requires explicit cooperative + buyer consent and verified member payout routes.
--   - Rung 3 (direct by default): cooperative receives only coop_margin_bps; remainder flows to members.

ALTER TABLE allocation_members
  ADD COLUMN IF NOT EXISTS payout_address TEXT;

CREATE TABLE IF NOT EXISTS commitment_rung_settings (
  contract_id          TEXT PRIMARY KEY,
  transparency_rung    INTEGER NOT NULL DEFAULT 1 CHECK (transparency_rung IN (1, 2, 3)),
  coop_margin_bps      INTEGER NOT NULL DEFAULT 0 CHECK (coop_margin_bps BETWEEN 0 AND 10000),
  rung2_coop_consented BOOLEAN NOT NULL DEFAULT false,
  rung2_buyer_consented BOOLEAN NOT NULL DEFAULT false,
  rung2_coop_signed_at TIMESTAMPTZ,
  rung2_buyer_signed_at TIMESTAMPTZ,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
