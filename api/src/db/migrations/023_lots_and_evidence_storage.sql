-- Offline warehouse lot intake (#533), lot-bound confirm-delivery (#534) and
-- content-addressed evidence storage (#535).

CREATE TABLE IF NOT EXISTS warehouse_lots (
  id                TEXT PRIMARY KEY CHECK (char_length(id) BETWEEN 4 AND 80),
  idempotency_key   TEXT NOT NULL UNIQUE CHECK (char_length(idempotency_key) BETWEEN 8 AND 200),
  request_hash      TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  crop              TEXT NOT NULL CHECK (char_length(crop) BETWEEN 1 AND 80),
  grade_index       INTEGER NOT NULL CHECK (grade_index >= 0),
  weight_kg         NUMERIC(14, 3) NOT NULL CHECK (weight_kg > 0),
  moisture_pct      NUMERIC(5, 2) CHECK (moisture_pct IS NULL OR (moisture_pct >= 0 AND moisture_pct <= 100)),
  bag_count         INTEGER NOT NULL CHECK (bag_count > 0),
  bag_weights_kg    JSONB NOT NULL DEFAULT '[]'::jsonb,
  warehouse_address TEXT,
  contract_id       TEXT,
  bound_contract_id TEXT UNIQUE,
  photo_hashes      TEXT[] NOT NULL DEFAULT '{}',
  photos            JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS warehouse_lots_contract_idx ON warehouse_lots (contract_id);
CREATE INDEX IF NOT EXISTS warehouse_lots_created_idx ON warehouse_lots (created_at DESC);

-- Evidence files are now keyed by the hash of the bytes actually stored
-- (after EXIF stripping unless the uploader opted in), while content_sha256
-- stays the hash the party signed. The old inline CHECK required those two
-- to be equal; replace it so a stripped photo can keep both hashes.
ALTER TABLE dispute_evidence DROP CONSTRAINT IF EXISTS dispute_evidence_check;
ALTER TABLE dispute_evidence
  ADD CONSTRAINT dispute_evidence_kind_content_check CHECK (
    (kind = 'file' AND file_sha256 IS NOT NULL AND file_name IS NOT NULL AND media_type IS NOT NULL
       AND reading_label IS NULL AND reading_value IS NULL)
    OR (kind = 'note' AND note IS NOT NULL AND file_sha256 IS NULL AND reading_label IS NULL)
    OR (kind = 'reading' AND reading_label IS NOT NULL AND reading_value IS NOT NULL AND file_sha256 IS NULL)
  );

-- file_sha256 no longer has to exist in the Postgres fallback table: an
-- S3-compatible store holds the bytes when one is configured.
ALTER TABLE dispute_evidence DROP CONSTRAINT IF EXISTS dispute_evidence_file_sha256_fkey;
ALTER TABLE dispute_evidence ADD COLUMN IF NOT EXISTS exif_stripped BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE dispute_evidence ADD COLUMN IF NOT EXISTS file_size_bytes INTEGER;
