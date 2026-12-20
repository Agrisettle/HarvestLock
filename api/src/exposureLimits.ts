import { pool } from "./db/pool.js";
import { BadRequestError } from "./errors.js";

/**
 * Buyer-defined concentration limits (#555). A risk team caps total
 * exposure per cooperative, per region, or per crop; the creation wizard
 * checks a prospective commitment against these before the buyer signs,
 * warning or blocking depending on the limit's mode.
 *
 * Exposure is tracked in `exposure_commitments`, a ledger separate from
 * the on-chain-mirrored `commitments` table (which has no region/crop
 * columns — adding them would mean extending the Soroban contract, out
 * of scope here). A caller records a commitment's amount here once its
 * initialize transaction has actually been submitted; checkExposure reads
 * that ledger, it never infers exposure from `commitments`.
 */

export type ExposureScopeType = "cooperative" | "region" | "crop";
export type ExposureLimitMode = "warn" | "block";

export interface ExposureLimitRow {
  id: string;
  scope_type: ExposureScopeType;
  scope_value: string;
  limit_amount: string;
  mode: ExposureLimitMode;
  created_at: string;
}

export interface ExposureBreach {
  scopeType: ExposureScopeType;
  scopeValue: string;
  mode: ExposureLimitMode;
  limitAmount: string;
  /** Existing recorded exposure for this scope, before adding the candidate amount. */
  currentAmount: string;
  /** currentAmount + the candidate amount being checked. */
  projectedAmount: string;
}

const SCOPE_TYPES: readonly ExposureScopeType[] = ["cooperative", "region", "crop"];
const MODES: readonly ExposureLimitMode[] = ["warn", "block"];

function requireScopeType(value: unknown): ExposureScopeType {
  if (typeof value !== "string" || !SCOPE_TYPES.includes(value as ExposureScopeType)) {
    throw new BadRequestError(`scopeType must be one of ${SCOPE_TYPES.join(", ")}, got ${value}`);
  }
  return value as ExposureScopeType;
}

function requireMode(value: unknown): ExposureLimitMode {
  if (value == null) return "warn";
  if (typeof value !== "string" || !MODES.includes(value as ExposureLimitMode)) {
    throw new BadRequestError(`mode must be one of ${MODES.join(", ")}, got ${value}`);
  }
  return value as ExposureLimitMode;
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BadRequestError(`${field} is required`);
  }
  return value.trim();
}

function requirePositiveAmount(value: unknown, field: string): bigint {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new BadRequestError(`${field} must be an integer, got ${value}`);
  }
  let amount: bigint;
  try {
    amount = BigInt(value);
  } catch {
    throw new BadRequestError(`${field} must be an integer, got ${value}`);
  }
  if (amount <= 0n) {
    throw new BadRequestError(`${field} must be positive, got ${value}`);
  }
  return amount;
}

export async function createExposureLimit(input: {
  scopeType: unknown;
  scopeValue: unknown;
  limitAmount: unknown;
  mode?: unknown;
}): Promise<ExposureLimitRow> {
  const scopeType = requireScopeType(input.scopeType);
  const scopeValue = requireNonEmptyString(input.scopeValue, "scopeValue");
  const limitAmount = requirePositiveAmount(input.limitAmount, "limitAmount");
  const mode = requireMode(input.mode);

  const { rows } = await pool.query<ExposureLimitRow>(
    `INSERT INTO exposure_limits (scope_type, scope_value, limit_amount, mode)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (scope_type, scope_value)
     DO UPDATE SET limit_amount = EXCLUDED.limit_amount, mode = EXCLUDED.mode
     RETURNING id, scope_type, scope_value, limit_amount::text, mode, created_at`,
    [scopeType, scopeValue, limitAmount.toString(), mode],
  );
  return rows[0]!;
}

export async function listExposureLimits(): Promise<ExposureLimitRow[]> {
  const { rows } = await pool.query<ExposureLimitRow>(
    `SELECT id, scope_type, scope_value, limit_amount::text, mode, created_at
     FROM exposure_limits ORDER BY scope_type, scope_value`,
  );
  return rows;
}

export async function deleteExposureLimit(id: string): Promise<void> {
  await pool.query("DELETE FROM exposure_limits WHERE id = $1", [id]);
}

interface ExposureCandidate {
  cooperativeAddress: unknown;
  region?: unknown;
  crop?: unknown;
  amount: unknown;
}

function scopeCandidates(input: ExposureCandidate): { scopeType: ExposureScopeType; scopeValue: string; column: string }[] {
  const cooperativeAddress = requireNonEmptyString(input.cooperativeAddress, "cooperativeAddress");
  const candidates: { scopeType: ExposureScopeType; scopeValue: string; column: string }[] = [
    { scopeType: "cooperative", scopeValue: cooperativeAddress, column: "cooperative_address" },
  ];
  if (typeof input.region === "string" && input.region.trim().length > 0) {
    candidates.push({ scopeType: "region", scopeValue: input.region.trim(), column: "region" });
  }
  if (typeof input.crop === "string" && input.crop.trim().length > 0) {
    candidates.push({ scopeType: "crop", scopeValue: input.crop.trim(), column: "crop" });
  }
  return candidates;
}

/**
 * Checks a prospective commitment's amount against every configured
 * limit matching its cooperative, region, and crop. Returns one breach
 * per limit that recording this amount would exceed — the caller decides
 * what to do with a mix of warn/block breaches (the wizard blocks
 * submission if any breach has mode "block").
 */
export async function checkExposure(input: ExposureCandidate): Promise<ExposureBreach[]> {
  const amount = requirePositiveAmount(input.amount, "amount");
  const candidates = scopeCandidates(input);
  if (candidates.length === 0) return [];

  // One OR'd condition per candidate (at most 3: cooperative/region/crop)
  // rather than a tuple-vs-array comparison -- Postgres has no `= ANY`
  // over (scope_type, scope_value) pairs without an explicit composite
  // type, and this table is small enough that a handful of conditions
  // costs nothing.
  const conditions = candidates.map((_, i) => `(scope_type = $${i * 2 + 1} AND scope_value = $${i * 2 + 2})`);
  const params = candidates.flatMap((c) => [c.scopeType, c.scopeValue]);
  const { rows: limits } = await pool.query<ExposureLimitRow>(
    `SELECT id, scope_type, scope_value, limit_amount::text, mode, created_at
     FROM exposure_limits
     WHERE ${conditions.join(" OR ")}`,
    params,
  );
  if (limits.length === 0) return [];

  const breaches: ExposureBreach[] = [];
  for (const limit of limits) {
    const candidate = candidates.find((c) => c.scopeType === limit.scope_type && c.scopeValue === limit.scope_value)!;
    const { rows } = await pool.query<{ total: string | null }>(
      `SELECT SUM(amount)::text AS total FROM exposure_commitments WHERE ${candidate.column} = $1`,
      [candidate.scopeValue],
    );
    const currentAmount = BigInt(rows[0]?.total ?? "0");
    const projectedAmount = currentAmount + amount;
    if (projectedAmount > BigInt(limit.limit_amount)) {
      breaches.push({
        scopeType: limit.scope_type,
        scopeValue: limit.scope_value,
        mode: limit.mode,
        limitAmount: limit.limit_amount,
        currentAmount: currentAmount.toString(),
        projectedAmount: projectedAmount.toString(),
      });
    }
  }
  return breaches;
}

export interface ExposureCommitmentRow {
  id: string;
  cooperative_address: string;
  region: string | null;
  crop: string | null;
  amount: string;
  created_at: string;
}

/** Records a commitment's amount toward future exposure checks, once its initialize transaction has actually been submitted. */
export async function recordExposureCommitment(input: ExposureCandidate): Promise<ExposureCommitmentRow> {
  const amount = requirePositiveAmount(input.amount, "amount");
  const cooperativeAddress = requireNonEmptyString(input.cooperativeAddress, "cooperativeAddress");
  const region = typeof input.region === "string" && input.region.trim().length > 0 ? input.region.trim() : null;
  const crop = typeof input.crop === "string" && input.crop.trim().length > 0 ? input.crop.trim() : null;

  const { rows } = await pool.query<ExposureCommitmentRow>(
    `INSERT INTO exposure_commitments (cooperative_address, region, crop, amount)
     VALUES ($1, $2, $3, $4)
     RETURNING id, cooperative_address, region, crop, amount::text, created_at`,
    [cooperativeAddress, region, crop, amount.toString()],
  );
  return rows[0]!;
}
