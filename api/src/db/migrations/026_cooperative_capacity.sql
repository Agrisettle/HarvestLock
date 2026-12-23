-- Cooperative declared capacity (#537): guards against pledging the same
-- produce to two active commitments. Also adds contracted_quantity to the
-- commitments cache so active exposure can be summed without a chain read.
ALTER TABLE commitments
  ADD COLUMN IF NOT EXISTS contracted_quantity BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS cooperative_capacities (
  cooperative_address TEXT PRIMARY KEY,
  capacity_quantity   NUMERIC(39, 0) NOT NULL CHECK (capacity_quantity > 0),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
