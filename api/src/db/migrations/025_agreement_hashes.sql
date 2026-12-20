-- Signed agreement PDFs whose hash matches the on-chain terms (#556).
-- The PDF itself is generated on demand straight from the live chain read
-- (get_commitment + get_oracle_config -- src/agreement/terms.ts), never
-- stored here. This table only remembers, for each commitment whose
-- agreement has been generated at least once, the canonical-terms hash
-- that generation produced, so the verify route can look up "which
-- commitment does this uploaded PDF's embedded hash belong to" without
-- re-deriving every known commitment's terms from the chain per request.
CREATE TABLE IF NOT EXISTS agreement_hashes (
  contract_id   TEXT PRIMARY KEY,
  terms_hash    TEXT NOT NULL,
  locale        TEXT NOT NULL DEFAULT 'en',
  generated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Looked up by hash (the verify route's only input), and a hash is
-- supposed to identify at most one commitment's terms (SHA-256 over a
-- canonical JSON document that embeds the contract_id itself), so a
-- unique index both speeds the lookup and catches a canonicalization bug
-- that let two different commitments collide.
CREATE UNIQUE INDEX IF NOT EXISTS agreement_hashes_terms_hash_uidx
  ON agreement_hashes (terms_hash);
