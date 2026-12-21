-- Lot quality certificates (#538): a portable PDF document generated from
-- intake data and hashed so anyone can verify it on a public page.
CREATE TABLE IF NOT EXISTS lot_certificates (
  certificate_id TEXT PRIMARY KEY,
  lot_id         TEXT NOT NULL UNIQUE REFERENCES warehouse_lots (id) ON DELETE CASCADE,
  crop           TEXT NOT NULL,
  grade_index    INTEGER NOT NULL,
  weight_kg      NUMERIC(14, 3) NOT NULL,
  moisture_pct   NUMERIC(5, 2),
  inspector      TEXT NOT NULL,
  issued_at      TIMESTAMPTZ NOT NULL,
  data_hash      TEXT NOT NULL CHECK (data_hash ~ '^[0-9a-f]{64}$'),
  pdf_sha256     TEXT NOT NULL CHECK (pdf_sha256 ~ '^[0-9a-f]{64}$'),
  pdf_bytes      BYTEA NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
