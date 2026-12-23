import { pool } from "./pool.js";
import { BadRequestError, HttpError } from "../errors.js";

/**
 * Cooperative declared capacity (#537). An off-chain guard against pledging
 * the same harvest to two active commitments: the sum of contracted_quantity
 * across non-terminal commitments cannot exceed the cooperative's declared
 * capacity. No declared capacity means no cap is enforced.
 */

const TERMINAL_STATUSES = ["Settled", "SettledBySplit", "Cancelled", "Defaulted", "Forfeited"] as const;
const NEAR_CAPACITY_BPS = 8_000;

export interface CooperativeCapacityRow {
  cooperative_address: string;
  capacity_quantity: string;
  updated_at: string;
}

export interface CooperativeCapacityStatus {
  cooperativeAddress: string;
  capacityQuantity: string | null;
  committedQuantity: string;
  pendingQuantity: string;
  projectedQuantity: string;
  activeCommitments: number;
  utilizationBps: number | null;
  nearCapacity: boolean;
  exceedsCapacity: boolean;
}

function parseQuantity(value: unknown, field: string): bigint {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new BadRequestError(`${field} must be an integer, got ${value}`);
  }
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    throw new BadRequestError(`${field} must be an integer, got ${value}`);
  }
  if (parsed <= 0n) throw new BadRequestError(`${field} must be positive, got ${value}`);
  if (parsed > 2n ** 63n - 1n) throw new BadRequestError(`${field} is too large`);
  return parsed;
}

export async function setCooperativeCapacity(
  cooperativeAddress: string,
  capacityQuantity: unknown,
): Promise<CooperativeCapacityRow> {
  const capacity = parseQuantity(capacityQuantity, "capacityQuantity");
  const { rows } = await pool.query<CooperativeCapacityRow>(
    `INSERT INTO cooperative_capacities (cooperative_address, capacity_quantity, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (cooperative_address) DO UPDATE SET
       capacity_quantity = EXCLUDED.capacity_quantity,
       updated_at = now()
     RETURNING cooperative_address, capacity_quantity::text, updated_at`,
    [cooperativeAddress, capacity.toString()],
  );
  return rows[0]!;
}

function parsePendingQuantity(value: unknown): bigint {
  if (value === undefined || value === null || value === "") return 0n;
  if (typeof value !== "string" && typeof value !== "number") {
    throw new BadRequestError(`pendingQuantity must be a non-negative integer, got ${value}`);
  }
  let parsed: bigint;
  try {
    parsed = BigInt(value);
  } catch {
    throw new BadRequestError(`pendingQuantity must be a non-negative integer, got ${value}`);
  }
  if (parsed < 0n) throw new BadRequestError(`pendingQuantity must be positive, got ${value}`);
  if (parsed > 2n ** 63n - 1n) throw new BadRequestError("pendingQuantity is too large");
  return parsed;
}

export async function getCooperativeCapacityStatus(
  cooperativeAddress: string,
  pendingQuantityInput: unknown = 0,
): Promise<CooperativeCapacityStatus> {
  const pending = parsePendingQuantity(pendingQuantityInput);

  const capRes = await pool.query<{ capacity_quantity: string }>(
    `SELECT capacity_quantity::text FROM cooperative_capacities WHERE cooperative_address = $1`,
    [cooperativeAddress],
  );
  const capacityRaw = capRes.rows[0]?.capacity_quantity ?? null;
  const capacity = capacityRaw === null ? null : BigInt(capacityRaw);

  const activeRes = await pool.query<{ total: string | null; count: string }>(
    `SELECT COALESCE(SUM(contracted_quantity), 0)::text AS total, COUNT(*)::text AS count
     FROM commitments
     WHERE cooperative_address = $1
       AND status <> ALL($2::text[])`,
    [cooperativeAddress, TERMINAL_STATUSES],
  );
  const committed = BigInt(activeRes.rows[0]?.total ?? "0");
  const activeCommitments = Number(activeRes.rows[0]?.count ?? "0");
  const projected = committed + pending;
  const utilizationBps = capacity && capacity > 0n ? Number((projected * 10_000n) / capacity) : null;

  return {
    cooperativeAddress,
    capacityQuantity: capacity === null ? null : capacity.toString(),
    committedQuantity: committed.toString(),
    pendingQuantity: pending.toString(),
    projectedQuantity: projected.toString(),
    activeCommitments,
    utilizationBps,
    nearCapacity: capacity !== null && projected * 10_000n >= capacity * BigInt(NEAR_CAPACITY_BPS),
    exceedsCapacity: capacity !== null && projected > capacity,
  };
}

/**
 * Throws 409 when adding `contractedQuantity` to `cooperative`'s active
 * commitments would exceed its declared capacity. `excludeContractId` avoids
 * double-counting the commitment being initialized if it is already cached.
 */
export async function assertWithinCooperativeCapacity(
  cooperativeAddress: string,
  contractedQuantity: number | bigint,
  excludeContractId?: string,
): Promise<void> {
  const quantity = BigInt(contractedQuantity);
  const capRes = await pool.query<{ capacity_quantity: string }>(
    `SELECT capacity_quantity::text FROM cooperative_capacities WHERE cooperative_address = $1`,
    [cooperativeAddress],
  );
  const capacityRaw = capRes.rows[0]?.capacity_quantity;
  if (!capacityRaw) return;
  const capacity = BigInt(capacityRaw);

  const activeRes = await pool.query<{ total: string | null }>(
    `SELECT COALESCE(SUM(contracted_quantity), 0)::text AS total
     FROM commitments
     WHERE cooperative_address = $1
       AND status <> ALL($2::text[])
       AND ($3::text IS NULL OR contract_id <> $3::text)`,
    [cooperativeAddress, TERMINAL_STATUSES, excludeContractId ?? null],
  );
  const committed = BigInt(activeRes.rows[0]?.total ?? "0");
  const projected = committed + quantity;
  if (projected > capacity) {
    throw new HttpError(
      409,
      `cooperative ${cooperativeAddress} has ${committed.toString()} units already committed against a declared capacity of ${capacity.toString()}; adding ${quantity.toString()} would pledge ${projected.toString()} units (double-pledging guard)`,
    );
  }
}
