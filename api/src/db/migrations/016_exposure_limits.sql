-- Buyer-defined concentration limits (#555). A buyer org can cap total
-- exposure per cooperative, per region, or per crop; exposure_commitments
-- is a lightweight ledger of amounts counted toward those limits,
-- recorded once a commitment's initialize transaction has actually been
-- submitted (not derived from the on-chain-mirrored `commitments` table,
-- which has no region/crop columns and is out of scope to extend here).

CREATE TABLE IF NOT EXISTS exposure_limits (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_type    TEXT NOT NULL CHECK (scope_type IN ('cooperative', 'region', 'crop')),
  scope_value   TEXT NOT NULL,
  limit_amount  NUMERIC(39, 0) NOT NULL CHECK (limit_amount > 0),
  mode          TEXT NOT NULL DEFAULT 'warn' CHECK (mode IN ('warn', 'block')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS exposure_limits_scope_uidx
  ON exposure_limits (scope_type, scope_value);

CREATE TABLE IF NOT EXISTS exposure_commitments (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cooperative_address  TEXT NOT NULL,
  region               TEXT,
  crop                 TEXT,
  amount               NUMERIC(39, 0) NOT NULL CHECK (amount > 0),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS exposure_commitments_cooperative_idx ON exposure_commitments (cooperative_address);
CREATE INDEX IF NOT EXISTS exposure_commitments_region_idx ON exposure_commitments (region);
CREATE INDEX IF NOT EXISTS exposure_commitments_crop_idx ON exposure_commitments (crop);
