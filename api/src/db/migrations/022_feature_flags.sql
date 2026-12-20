-- Feature flags for staged rollout of new capabilities (#625).
-- Every money-moving capability is strictly default-off at the schema level
-- so new financial flows roll out only to explicitly targeted organisations
-- (or via deliberate staged percentage rollout).

CREATE TABLE IF NOT EXISTS feature_flags (
  flag_key        TEXT PRIMARY KEY,
  description     TEXT NOT NULL DEFAULT '',
  money_moving    BOOLEAN NOT NULL DEFAULT true,
  default_enabled BOOLEAN NOT NULL DEFAULT false,
  rollout_pct     SMALLINT NOT NULL DEFAULT 0 CHECK (rollout_pct >= 0 AND rollout_pct <= 100),
  updated_by      TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT feature_flags_money_moving_default_off
    CHECK (NOT money_moving OR default_enabled = false)
);

CREATE TABLE IF NOT EXISTS feature_flag_org_overrides (
  flag_key   TEXT NOT NULL REFERENCES feature_flags(flag_key) ON DELETE CASCADE,
  org_id     TEXT NOT NULL,
  enabled    BOOLEAN NOT NULL,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (flag_key, org_id)
);

CREATE INDEX IF NOT EXISTS idx_feature_flag_org_overrides_org
  ON feature_flag_org_overrides (org_id);

INSERT INTO feature_flags (flag_key, description, money_moving, default_enabled, rollout_pct)
VALUES
  ('rungs', 'Staged risk rungs (consent, margin, collateralized flows)', true, false, 0),
  ('vouchers', 'Input voucher disbursement tied to locked commitments', true, false, 0),
  ('sdp_payouts', 'Stellar Disbursement Platform member payouts', true, false, 0),
  ('yield', 'Idle escrow yield allocation', true, false, 0),
  ('receivables_marketplace', 'Lender receivables financing marketplace', true, false, 0),
  ('pull_claims', 'Member self-service pull-based Merkle payout claims', true, false, 0),
  ('over_delivery_topup', 'Buyer first-refusal on-chain over-delivery top-ups', true, false, 0),
  ('break_clause', 'Contract break-clause early exit with penalty settlement', true, false, 0)
ON CONFLICT (flag_key) DO NOTHING;
