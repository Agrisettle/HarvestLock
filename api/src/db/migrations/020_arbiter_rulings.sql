-- Arbiter console (issue #580): conflict-of-interest declarations and the
-- signed text of each ruling. Both are append-only. The chain holds the
-- ruling's effect (the outcome and the money); these tables hold what the
-- chain can't: the arbiter's reasons, and their declaration that they have
-- no conflict.

-- An arbiter declares, for one dispute, whether they have a conflict of
-- interest with any party. A ruling can only be built on a no-conflict
-- declaration (see arbiterRoutes.ts). A later declaration replaces an
-- earlier one for the same dispute; both are kept.
CREATE TABLE arbiter_declarations (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id      TEXT NOT NULL,
  -- The dispute_deadline when it was declared. For information only:
  -- accept_arbitration can extend the deadline mid-dispute, so it can't
  -- identify the dispute.
  dispute_deadline TEXT NOT NULL,
  arbiter_address  TEXT NOT NULL,
  has_conflict     BOOLEAN NOT NULL,
  statement        TEXT NOT NULL CHECK (char_length(statement) BETWEEN 1 AND 2000),
  signed_message   TEXT NOT NULL,
  signature        TEXT NOT NULL UNIQUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX arbiter_declarations_lookup_idx ON arbiter_declarations (contract_id, arbiter_address, created_at);

CREATE TABLE arbiter_rulings (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id      TEXT NOT NULL,
  dispute_deadline TEXT NOT NULL,
  arbiter_address  TEXT NOT NULL,
  declaration_id   UUID NOT NULL REFERENCES arbiter_declarations(id),
  method           TEXT NOT NULL CHECK (method IN ('arbiter_rule', 'arbiter_rule_split')),
  outcome          TEXT NOT NULL CHECK (outcome IN ('Resume', 'CancelAndRefund', 'ForfeitToBuyer', 'DefaultToCooperative', 'SplitFunds', 'SettleAsAttested')),
  cooperative_bps  INTEGER NOT NULL CHECK (cooperative_bps BETWEEN 0 AND 10000),
  ruling_text      TEXT NOT NULL CHECK (char_length(ruling_text) BETWEEN 1 AND 20000),
  text_sha256      TEXT NOT NULL CHECK (text_sha256 ~ '^[0-9a-f]{64}$'),
  signed_message   TEXT NOT NULL,
  signature        TEXT NOT NULL UNIQUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Set once, when the transaction carrying this ruling is found on chain
  -- and matches it. Only executed rulings are public.
  tx_hash          TEXT UNIQUE CHECK (tx_hash IS NULL OR tx_hash ~ '^[0-9a-f]{64}$'),
  executed_at      TIMESTAMPTZ,
  CHECK ((tx_hash IS NULL) = (executed_at IS NULL)),
  CHECK (method = 'arbiter_rule' OR (outcome = 'SplitFunds')),
  CHECK (outcome = 'SplitFunds' OR cooperative_bps = 0)
);
CREATE INDEX arbiter_rulings_contract_idx ON arbiter_rulings (contract_id, created_at);
-- The public list reads executed rulings only. A contract can have more
-- than one over its life: a Resume ruling returns it to its earlier status,
-- and it can be disputed again.
CREATE INDEX arbiter_rulings_executed_idx ON arbiter_rulings (contract_id) WHERE tx_hash IS NOT NULL;

CREATE FUNCTION arbiter_declarations_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'arbiter_declarations is append-only: declare again instead';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER arbiter_declarations_no_update
  BEFORE UPDATE OR DELETE ON arbiter_declarations
  FOR EACH ROW EXECUTE FUNCTION arbiter_declarations_append_only();

-- A ruling never changes, except to record its transaction once.
CREATE FUNCTION arbiter_rulings_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'arbiter_rulings is append-only';
  END IF;
  IF OLD.tx_hash IS NOT NULL
     OR NEW.tx_hash IS NULL
     OR (to_jsonb(NEW) - 'tx_hash' - 'executed_at') <> (to_jsonb(OLD) - 'tx_hash' - 'executed_at') THEN
    RAISE EXCEPTION 'arbiter_rulings is append-only: only an unexecuted ruling''s tx_hash can be set, once';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER arbiter_rulings_guard
  BEFORE UPDATE OR DELETE ON arbiter_rulings
  FOR EACH ROW EXECUTE FUNCTION arbiter_rulings_guard();
