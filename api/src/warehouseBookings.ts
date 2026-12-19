import { StrKey } from "@stellar/stellar-sdk";
import { pool } from "./db/pool.js";
import { BadRequestError, HttpError, NotFoundError } from "./errors.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function requireDay(day: unknown): string {
  if (typeof day !== "string" || !DATE_RE.test(day)) {
    throw new BadRequestError("day must be an ISO date (YYYY-MM-DD)");
  }
  return day;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BadRequestError(`${field} is required`);
  }
  return value.trim();
}

export interface WarehouseCapacityRow {
  warehouse_id: string;
  day: string;
  capacity_kg: number;
}

export interface WarehouseBookingRow {
  id: string;
  warehouse_id: string;
  day: string;
  slot_time: string;
  cooperative_address: string;
  contract_id: string;
  quantity_kg: number;
  status: "booked" | "cancelled";
  created_at: string;
}

export async function setWarehouseCapacity(input: {
  warehouseId: string;
  day: string;
  capacityKg: number;
}): Promise<WarehouseCapacityRow> {
  const warehouseId = requireNonEmpty(input.warehouseId, "warehouseId");
  const day = requireDay(input.day);
  if (!Number.isInteger(input.capacityKg) || input.capacityKg <= 0) {
    throw new BadRequestError("capacityKg must be a positive integer");
  }

  const { rows } = await pool.query<WarehouseCapacityRow & { day: Date | string }>(
    `INSERT INTO warehouse_capacities (warehouse_id, day, capacity_kg)
     VALUES ($1, $2::date, $3)
     ON CONFLICT (warehouse_id, day)
     DO UPDATE SET capacity_kg = EXCLUDED.capacity_kg
     RETURNING warehouse_id, day::text, capacity_kg`,
    [warehouseId, day, input.capacityKg],
  );
  return {
    warehouse_id: rows[0]!.warehouse_id,
    day: String(rows[0]!.day).slice(0, 10),
    capacity_kg: rows[0]!.capacity_kg,
  };
}

export async function bookDeliverySlot(input: {
  warehouseId: string;
  day: string;
  slotTime: string;
  cooperativeAddress: string;
  contractId: string;
  quantityKg: number;
}): Promise<{ booking: WarehouseBookingRow; remainingKg: number; warning: string | null }> {
  const warehouseId = requireNonEmpty(input.warehouseId, "warehouseId");
  const day = requireDay(input.day);
  const slotTime = requireNonEmpty(input.slotTime, "slotTime");
  const contractId = requireNonEmpty(input.contractId, "contractId");
  if (typeof input.cooperativeAddress !== "string" || !StrKey.isValidEd25519PublicKey(input.cooperativeAddress)) {
    throw new BadRequestError("cooperativeAddress must be a valid Stellar public key");
  }
  if (!Number.isInteger(input.quantityKg) || input.quantityKg <= 0) {
    throw new BadRequestError("quantityKg must be a positive integer");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${warehouseId}:${day}`]);

    const capRes = await client.query<{ capacity_kg: number }>(
      `SELECT capacity_kg FROM warehouse_capacities WHERE warehouse_id = $1 AND day = $2::date`,
      [warehouseId, day],
    );
    if (capRes.rows.length === 0) {
      throw new NotFoundError(`No capacity configured for warehouse ${warehouseId} on ${day}`);
    }
    const capacityKg = capRes.rows[0]!.capacity_kg;

    const slotConflict = await client.query(
      `SELECT id FROM warehouse_bookings
       WHERE warehouse_id = $1 AND day = $2::date AND slot_time = $3 AND status = 'booked'`,
      [warehouseId, day, slotTime],
    );
    if (slotConflict.rows.length > 0) {
      throw new HttpError(409, `Slot ${slotTime} at warehouse ${warehouseId} on ${day} is already booked`);
    }

    const usedRes = await client.query<{ used_kg: string }>(
      `SELECT COALESCE(SUM(quantity_kg), 0)::text AS used_kg
       FROM warehouse_bookings
       WHERE warehouse_id = $1 AND day = $2::date AND status = 'booked'`,
      [warehouseId, day],
    );
    const usedKg = Number(usedRes.rows[0]!.used_kg);
    if (usedKg + input.quantityKg > capacityKg) {
      throw new HttpError(
        409,
        `Warehouse ${warehouseId} on ${day} has ${capacityKg - usedKg} kg remaining, cannot book ${input.quantityKg} kg`,
      );
    }

    const insRes = await client.query<WarehouseBookingRow & { day: Date | string; created_at: Date }>(
      `INSERT INTO warehouse_bookings (
         warehouse_id, day, slot_time, cooperative_address, contract_id, quantity_kg
       ) VALUES ($1, $2::date, $3, $4, $5, $6)
       RETURNING id, warehouse_id, day::text, slot_time, cooperative_address, contract_id, quantity_kg, status, created_at`,
      [warehouseId, day, slotTime, input.cooperativeAddress, contractId, input.quantityKg],
    );
    await client.query("COMMIT");

    const newUsed = usedKg + input.quantityKg;
    const remainingKg = capacityKg - newUsed;
    const utilization = newUsed / capacityKg;
    const warning =
      utilization >= 0.8
        ? `Warehouse ${warehouseId} on ${day} is at ${Math.round(utilization * 100)}% capacity (${remainingKg} kg remaining)`
        : null;

    const r = insRes.rows[0]!;
    return {
      booking: {
        ...r,
        day: String(r.day).slice(0, 10),
        created_at: new Date(r.created_at).toISOString(),
      },
      remainingKg,
      warning,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function getWarehouseCalendar(params: {
  warehouseId: string;
  from: string;
  to: string;
}): Promise<{
  warehouseId: string;
  days: Array<{
    day: string;
    capacityKg: number;
    bookedKg: number;
    remainingKg: number;
    overbookingWarning: boolean;
    bookings: WarehouseBookingRow[];
  }>;
}> {
  const warehouseId = requireNonEmpty(params.warehouseId, "warehouseId");
  const from = requireDay(params.from);
  const to = requireDay(params.to);

  const capRes = await pool.query<{ day: string; capacity_kg: number }>(
    `SELECT day::text, capacity_kg FROM warehouse_capacities
     WHERE warehouse_id = $1 AND day >= $2::date AND day <= $3::date
     ORDER BY day ASC`,
    [warehouseId, from, to],
  );

  const bookRes = await pool.query<WarehouseBookingRow & { day: string; created_at: Date }>(
    `SELECT id, warehouse_id, day::text, slot_time, cooperative_address, contract_id, quantity_kg, status, created_at
     FROM warehouse_bookings
     WHERE warehouse_id = $1 AND day >= $2::date AND day <= $3::date AND status = 'booked'
     ORDER BY day ASC, slot_time ASC`,
    [warehouseId, from, to],
  );

  const byDay = new Map<string, WarehouseBookingRow[]>();
  for (const b of bookRes.rows) {
    const d = String(b.day).slice(0, 10);
    const list = byDay.get(d) ?? [];
    list.push({ ...b, day: d, created_at: new Date(b.created_at).toISOString() });
    byDay.set(d, list);
  }

  return {
    warehouseId,
    days: capRes.rows.map((c) => {
      const d = String(c.day).slice(0, 10);
      const bookings = byDay.get(d) ?? [];
      const bookedKg = bookings.reduce((sum, b) => sum + b.quantity_kg, 0);
      const remainingKg = c.capacity_kg - bookedKg;
      return {
        day: d,
        capacityKg: c.capacity_kg,
        bookedKg,
        remainingKg,
        overbookingWarning: bookedKg / c.capacity_kg >= 0.8,
        bookings,
      };
    }),
  };
}
