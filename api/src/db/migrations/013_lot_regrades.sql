-- Immutable lot re-grade history and party notifications (#620).
CREATE TABLE IF NOT EXISTS lot_regrades (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lot_id              TEXT NOT NULL,
  contract_id         TEXT NOT NULL,
  previous_grade      TEXT NOT NULL,
  new_grade           TEXT NOT NULL,
  reason              TEXT NOT NULL,
  evidence_url        TEXT NOT NULL,
  assessed_by         TEXT NOT NULL,
  buyer_address       TEXT NOT NULL,
  cooperative_address TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS lot_regrades_lot_idx ON lot_regrades (lot_id, created_at ASC);

CREATE OR REPLACE FUNCTION prevent_lot_regrades_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'lot_regrades is immutable and cannot be updated or deleted';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS lot_regrades_immutable_trg ON lot_regrades;
CREATE TRIGGER lot_regrades_immutable_trg
  BEFORE UPDATE OR DELETE ON lot_regrades
  FOR EACH ROW EXECUTE FUNCTION prevent_lot_regrades_mutation();

CREATE TABLE IF NOT EXISTS lot_regrade_notifications (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  regrade_id        UUID NOT NULL REFERENCES lot_regrades(id),
  recipient_address TEXT NOT NULL,
  recipient_role    TEXT NOT NULL CHECK (recipient_role IN ('buyer', 'cooperative')),
  lot_id            TEXT NOT NULL,
  contract_id       TEXT NOT NULL,
  previous_grade    TEXT NOT NULL,
  new_grade         TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS lot_regrade_notifications_recipient_idx
  ON lot_regrade_notifications (recipient_address, created_at DESC);
