-- Dispute evidence (issue #579): what each party submits while a commitment
-- is Disputed, for the shared timeline the parties and the arbiter read.
--
-- Append-only. A row is never edited or deleted: a party corrects its own
-- evidence by submitting a new row that supersedes the old one, and both
-- stay on the timeline. The trigger below enforces that in the database,
-- not just in the routes.

-- File contents, addressed by their SHA-256. Two parties uploading the same
-- photo store it once; the hash is what each entry signs.
CREATE TABLE evidence_files (
  sha256     TEXT PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  content    BYTEA NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE dispute_evidence (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id       TEXT NOT NULL,
  -- The dispute this was submitted under: each flag sets a new deadline,
  -- the same scoping as mediation_entries.
  dispute_deadline  TEXT NOT NULL,
  submitter_address TEXT NOT NULL,
  submitter_role    TEXT NOT NULL CHECK (submitter_role IN ('buyer', 'cooperative', 'warehouse_operator')),
  kind              TEXT NOT NULL CHECK (kind IN ('file', 'note', 'reading')),
  note              TEXT CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 4000),
  reading_label     TEXT CHECK (reading_label IS NULL OR char_length(reading_label) BETWEEN 1 AND 80),
  reading_value     TEXT CHECK (reading_value IS NULL OR reading_value ~ '^-?[0-9]{1,12}(\.[0-9]{1,6})?$'),
  reading_unit      TEXT CHECK (reading_unit IS NULL OR char_length(reading_unit) BETWEEN 1 AND 20),
  file_sha256       TEXT REFERENCES evidence_files(sha256),
  file_name         TEXT CHECK (file_name IS NULL OR char_length(file_name) BETWEEN 1 AND 200),
  media_type        TEXT CHECK (media_type IS NULL OR char_length(media_type) BETWEEN 3 AND 100),
  -- SHA-256 of the content (the file's bytes, the note's text, or the
  -- reading's canonical form). The signed message names it.
  content_sha256    TEXT NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  supersedes_id     UUID REFERENCES dispute_evidence(id),
  signed_message    TEXT NOT NULL,
  signature         TEXT NOT NULL UNIQUE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (kind = 'file' AND file_sha256 IS NOT NULL AND file_name IS NOT NULL AND media_type IS NOT NULL
       AND file_sha256 = content_sha256 AND reading_label IS NULL AND reading_value IS NULL)
    OR (kind = 'note' AND note IS NOT NULL AND file_sha256 IS NULL AND reading_label IS NULL)
    OR (kind = 'reading' AND reading_label IS NOT NULL AND reading_value IS NOT NULL AND file_sha256 IS NULL)
  )
);

-- An entry is superseded at most once, so the chain of corrections is a
-- straight line, never a fork.
CREATE UNIQUE INDEX dispute_evidence_supersedes_uidx ON dispute_evidence (supersedes_id) WHERE supersedes_id IS NOT NULL;
CREATE INDEX dispute_evidence_contract_idx ON dispute_evidence (contract_id, created_at);

CREATE FUNCTION dispute_evidence_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'dispute_evidence is append-only: supersede an entry instead of changing it';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER dispute_evidence_no_update
  BEFORE UPDATE OR DELETE ON dispute_evidence
  FOR EACH ROW EXECUTE FUNCTION dispute_evidence_append_only();

CREATE TRIGGER evidence_files_no_update
  BEFORE UPDATE OR DELETE ON evidence_files
  FOR EACH ROW EXECUTE FUNCTION dispute_evidence_append_only();
