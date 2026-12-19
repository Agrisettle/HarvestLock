-- Warehouse daily capacity calendar and cooperative delivery slot bookings (#619).
CREATE TABLE IF NOT EXISTS warehouse_capacities (
  warehouse_id TEXT NOT NULL,
  day          DATE NOT NULL,
  capacity_kg  INTEGER NOT NULL CHECK (capacity_kg > 0),
  PRIMARY KEY (warehouse_id, day)
);

CREATE TABLE IF NOT EXISTS warehouse_bookings (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  warehouse_id         TEXT NOT NULL,
  day                  DATE NOT NULL,
  slot_time            TEXT NOT NULL,
  cooperative_address  TEXT NOT NULL,
  contract_id          TEXT NOT NULL,
  quantity_kg          INTEGER NOT NULL CHECK (quantity_kg > 0),
  status               TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'cancelled')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS warehouse_bookings_active_slot_uidx
  ON warehouse_bookings (warehouse_id, day, slot_time)
  WHERE status = 'booked';

CREATE INDEX IF NOT EXISTS warehouse_bookings_day_idx
  ON warehouse_bookings (warehouse_id, day);
