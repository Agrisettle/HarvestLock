-- Structured mediation before arbitration (issue #582). One thread per
-- dispute: `dispute_deadline` is set afresh by every flag_dispute, so the
-- pair (contract_id, dispute_deadline) names one dispute without any
-- extra on-chain counter.
--
-- Entries are append-only. A message is never edited; an offer only moves
-- open -> accepted | withdrawn | superseded, and every such move adds a
-- `system` entry, so the thread is its own audit trail.
--
-- `signature` is the author's SEP-53 signed-message signature over the
-- exact text in `signed_message`; both are kept so anyone can re-verify
-- who wrote what. UNIQUE on signature makes a replayed request a no-op
-- error rather than a duplicate.

CREATE TABLE mediation_entries (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id      TEXT NOT NULL,
  dispute_deadline TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('message', 'offer', 'system')),
  author_address   TEXT,
  body             TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  offer_type       TEXT CHECK (offer_type IN ('resume', 'split')),
  cooperative_bps  INTEGER CHECK (cooperative_bps BETWEEN 0 AND 10000),
  status           TEXT CHECK (status IN ('open', 'accepted', 'withdrawn', 'superseded')),
  accepted_by      TEXT,
  proposal_id      UUID,
  -- For system entries: the offer the event is about.
  offer_id         UUID REFERENCES mediation_entries(id),
  signed_message   TEXT,
  signature        TEXT UNIQUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (kind = 'system' OR (author_address IS NOT NULL AND signed_message IS NOT NULL AND signature IS NOT NULL)),
  CHECK ((kind = 'offer') = (offer_type IS NOT NULL AND status IS NOT NULL)),
  CHECK (offer_type IS DISTINCT FROM 'split' OR cooperative_bps IS NOT NULL),
  CHECK (offer_type IS DISTINCT FROM 'resume' OR cooperative_bps IS NULL)
);

CREATE INDEX mediation_entries_thread_idx ON mediation_entries (contract_id, dispute_deadline, created_at);
