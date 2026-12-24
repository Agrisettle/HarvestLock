CREATE TABLE IF NOT EXISTS feature_flags (
  key             TEXT PRIMARY KEY,
  description     TEXT NOT NULL,
  default_enabled BOOLEAN NOT NULL DEFAULT false,
  money_moving    BOOLEAN NOT NULL DEFAULT false,
  updated_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS feature_flag_targets (
  flag_key        TEXT NOT NULL REFERENCES feature_flags(key) ON DELETE CASCADE,
  organisation_id TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  enabled         BOOLEAN NOT NULL,
  updated_by      TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (flag_key, organisation_id)
);

INSERT INTO feature_flags (key, description, default_enabled, money_moving)
VALUES
  ('rungs', 'Transparency rung capabilities', false, false),
  ('vouchers', 'Cooperative voucher issuance and redemption', false, true),
  ('sdp_payouts', 'SDP member payouts', false, true),
  ('yield', 'Yield products and payouts', false, true)
ON CONFLICT (key) DO NOTHING;
