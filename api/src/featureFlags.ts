import { createHash } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";

export interface FeatureFlagDefinition {
  flagKey: string;
  description: string;
  /** True for any capability that moves or commits funds. Must default to off. */
  moneyMoving: boolean;
  defaultEnabled: boolean;
  /** Deterministic staged percentage rollout across orgs without an explicit override (0..100). */
  rolloutPct: number;
  updatedBy: string | null;
  updatedAt: string;
}

export interface FeatureFlagOrgOverride {
  flagKey: string;
  orgId: string;
  enabled: boolean;
  updatedBy: string | null;
  updatedAt: string;
}

export interface FeatureFlagWithOverrides extends FeatureFlagDefinition {
  orgOverrides: Record<string, boolean>;
}

export type FlagEvaluationReason =
  | "unknown_flag"
  | "org_override"
  | "rollout_pct"
  | "default";

export interface FlagEvaluationResult {
  flagKey: string;
  enabled: boolean;
  reason: FlagEvaluationReason;
  moneyMoving: boolean;
}

export interface UpsertFeatureFlagInput {
  flagKey: string;
  description?: string;
  moneyMoving?: boolean;
  defaultEnabled?: boolean;
  rolloutPct?: number;
  updatedBy?: string | null;
}

export interface FeatureFlagStore {
  getFlag(flagKey: string): Promise<FeatureFlagDefinition | null>;
  listFlags(): Promise<FeatureFlagWithOverrides[]>;
  getOrgOverride(flagKey: string, orgId: string): Promise<boolean | null>;
  getAllOrgOverrides(orgId: string): Promise<Record<string, boolean>>;
  upsertFlag(input: UpsertFeatureFlagInput): Promise<FeatureFlagDefinition>;
  setOrgOverride(
    flagKey: string,
    orgId: string,
    enabled: boolean,
    updatedBy?: string | null,
  ): Promise<FeatureFlagOrgOverride>;
  deleteOrgOverride(flagKey: string, orgId: string): Promise<boolean>;
}

export interface QueryablePool {
  query<T = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

const FLAG_KEY_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;

/**
 * Canonical catalog of HarvestLock staged-rollout capabilities (#625).
 * Every money-moving feature MUST have `moneyMoving: true` and `defaultEnabled: false`.
 */
export const DEFAULT_FEATURE_FLAGS: readonly Readonly<{
  flagKey: string;
  description: string;
  moneyMoving: boolean;
  defaultEnabled: boolean;
  rolloutPct: number;
}>[] = Object.freeze([
  {
    flagKey: "rungs",
    description: "Staged risk rungs (consent, margin, collateralized flows)",
    moneyMoving: true,
    defaultEnabled: false,
    rolloutPct: 0,
  },
  {
    flagKey: "vouchers",
    description: "Input voucher disbursement tied to locked commitments",
    moneyMoving: true,
    defaultEnabled: false,
    rolloutPct: 0,
  },
  {
    flagKey: "sdp_payouts",
    description: "Stellar Disbursement Platform member payouts",
    moneyMoving: true,
    defaultEnabled: false,
    rolloutPct: 0,
  },
  {
    flagKey: "yield",
    description: "Idle escrow yield allocation",
    moneyMoving: true,
    defaultEnabled: false,
    rolloutPct: 0,
  },
  {
    flagKey: "receivables_marketplace",
    description: "Lender receivables financing marketplace",
    moneyMoving: true,
    defaultEnabled: false,
    rolloutPct: 0,
  },
  {
    flagKey: "pull_claims",
    description: "Member self-service pull-based Merkle payout claims",
    moneyMoving: true,
    defaultEnabled: false,
    rolloutPct: 0,
  },
  {
    flagKey: "over_delivery_topup",
    description: "Buyer first-refusal on-chain over-delivery top-ups",
    moneyMoving: true,
    defaultEnabled: false,
    rolloutPct: 0,
  },
  {
    flagKey: "break_clause",
    description: "Contract break-clause early exit with penalty settlement",
    moneyMoving: true,
    defaultEnabled: false,
    rolloutPct: 0,
  },
]);

export function validateFlagKey(flagKey: string): void {
  if (!FLAG_KEY_PATTERN.test(flagKey)) {
    throw new Error(
      `Invalid flagKey '${flagKey}': must match ${FLAG_KEY_PATTERN.source}`,
    );
  }
}

export function validateFlagSafety(input: {
  flagKey: string;
  moneyMoving: boolean;
  defaultEnabled: boolean;
  rolloutPct: number;
}): void {
  validateFlagKey(input.flagKey);
  if (input.moneyMoving && input.defaultEnabled) {
    throw new Error(
      `Money-moving feature flag '${input.flagKey}' must remain default-off (defaultEnabled cannot be true)`,
    );
  }
  if (!Number.isInteger(input.rolloutPct) || input.rolloutPct < 0 || input.rolloutPct > 100) {
    throw new Error(`rolloutPct must be an integer between 0 and 100 (got ${input.rolloutPct})`);
  }
}

/**
 * Deterministic 0..99 rollout bucket for `(flagKey, orgId)` using SHA-256 so
 * staged rollouts never flap across restarts or API instances.
 */
export function computeRolloutBucket(flagKey: string, orgId: string): number {
  const digest = createHash("sha256").update(`${flagKey}:${orgId}`).digest();
  const value = digest.readUInt32BE(0);
  return value % 100;
}

/**
 * Pure flag evaluator:
 * 1. Unknown flags fail closed (`enabled: false`).
 * 2. Per-organisation override wins over rollout percentage and default.
 * 3. Staged percentage rollout applies deterministically when `orgId` is provided and `rolloutPct > 0`.
 * 4. Default applies last (money-moving flags always resolve `false` at default).
 */
export function evaluateFlag(
  definition: FeatureFlagDefinition | null | undefined,
  orgOverride: boolean | null | undefined,
  orgId?: string | null,
): FlagEvaluationResult {
  if (!definition) {
    return {
      flagKey: "",
      enabled: false,
      reason: "unknown_flag",
      moneyMoving: true,
    };
  }

  if (typeof orgOverride === "boolean") {
    return {
      flagKey: definition.flagKey,
      enabled: orgOverride,
      reason: "org_override",
      moneyMoving: definition.moneyMoving,
    };
  }

  const normalizedOrg = typeof orgId === "string" ? orgId.trim() : "";
  if (normalizedOrg && definition.rolloutPct > 0) {
    const bucket = computeRolloutBucket(definition.flagKey, normalizedOrg);
    if (bucket < definition.rolloutPct) {
      return {
        flagKey: definition.flagKey,
        enabled: true,
        reason: "rollout_pct",
        moneyMoving: definition.moneyMoving,
      };
    }
  }

  // Defense-in-depth: even if a corrupt row had defaultEnabled=true on a
  // money-moving flag, fail closed to false.
  const effectiveDefault = definition.moneyMoving ? false : definition.defaultEnabled;
  return {
    flagKey: definition.flagKey,
    enabled: effectiveDefault,
    reason: "default",
    moneyMoving: definition.moneyMoving,
  };
}

/**
 * In-memory feature flag store pre-seeded with `DEFAULT_FEATURE_FLAGS`.
 * Ideal for unit tests and local dev without Postgres.
 */
export class InMemoryFeatureFlagStore implements FeatureFlagStore {
  private readonly flags = new Map<string, FeatureFlagDefinition>();
  private readonly overrides = new Map<string, Map<string, FeatureFlagOrgOverride>>();

  constructor(seedDefaults = true) {
    if (seedDefaults) {
      this.reset();
    }
  }

  reset(): void {
    this.flags.clear();
    this.overrides.clear();
    const now = new Date().toISOString();
    for (const def of DEFAULT_FEATURE_FLAGS) {
      this.flags.set(def.flagKey, {
        ...def,
        updatedBy: null,
        updatedAt: now,
      });
    }
  }

  async getFlag(flagKey: string): Promise<FeatureFlagDefinition | null> {
    const found = this.flags.get(flagKey);
    return found ? { ...found } : null;
  }

  async listFlags(): Promise<FeatureFlagWithOverrides[]> {
    const items: FeatureFlagWithOverrides[] = [];
    for (const def of this.flags.values()) {
      const orgMap = this.overrides.get(def.flagKey);
      const orgOverrides: Record<string, boolean> = {};
      if (orgMap) {
        for (const [orgId, ov] of orgMap.entries()) {
          orgOverrides[orgId] = ov.enabled;
        }
      }
      items.push({ ...def, orgOverrides });
    }
    return items.sort((a, b) => a.flagKey.localeCompare(b.flagKey));
  }

  async getOrgOverride(flagKey: string, orgId: string): Promise<boolean | null> {
    const found = this.overrides.get(flagKey)?.get(orgId);
    return found ? found.enabled : null;
  }

  async getAllOrgOverrides(orgId: string): Promise<Record<string, boolean>> {
    const result: Record<string, boolean> = {};
    for (const [flagKey, orgMap] of this.overrides.entries()) {
      const ov = orgMap.get(orgId);
      if (ov) result[flagKey] = ov.enabled;
    }
    return result;
  }

  async upsertFlag(input: UpsertFeatureFlagInput): Promise<FeatureFlagDefinition> {
    const existing = this.flags.get(input.flagKey);
    const moneyMoving = input.moneyMoving ?? existing?.moneyMoving ?? true;
    const defaultEnabled = input.defaultEnabled ?? existing?.defaultEnabled ?? false;
    const rolloutPct = input.rolloutPct ?? existing?.rolloutPct ?? 0;
    const description = input.description ?? existing?.description ?? "";

    validateFlagSafety({
      flagKey: input.flagKey,
      moneyMoving,
      defaultEnabled,
      rolloutPct,
    });

    const record: FeatureFlagDefinition = {
      flagKey: input.flagKey,
      description,
      moneyMoving,
      defaultEnabled,
      rolloutPct,
      updatedBy: input.updatedBy ?? null,
      updatedAt: new Date().toISOString(),
    };
    this.flags.set(input.flagKey, record);
    return { ...record };
  }

  async setOrgOverride(
    flagKey: string,
    orgId: string,
    enabled: boolean,
    updatedBy: string | null = null,
  ): Promise<FeatureFlagOrgOverride> {
    if (!this.flags.has(flagKey)) {
      throw new Error(`Unknown feature flag '${flagKey}'`);
    }
    const trimmedOrg = orgId.trim();
    if (!trimmedOrg) {
      throw new Error("orgId must be non-empty");
    }
    let orgMap = this.overrides.get(flagKey);
    if (!orgMap) {
      orgMap = new Map();
      this.overrides.set(flagKey, orgMap);
    }
    const override: FeatureFlagOrgOverride = {
      flagKey,
      orgId: trimmedOrg,
      enabled,
      updatedBy,
      updatedAt: new Date().toISOString(),
    };
    orgMap.set(trimmedOrg, override);
    return { ...override };
  }

  async deleteOrgOverride(flagKey: string, orgId: string): Promise<boolean> {
    return this.overrides.get(flagKey)?.delete(orgId.trim()) ?? false;
  }
}

interface FlagDbRow {
  flag_key: string;
  description: string;
  money_moving: boolean;
  default_enabled: boolean;
  rollout_pct: number;
  updated_by: string | null;
  updated_at: string | Date;
}

interface OverrideDbRow {
  flag_key: string;
  org_id: string;
  enabled: boolean;
  updated_by: string | null;
  updated_at: string | Date;
}

function rowToDefinition(row: FlagDbRow): FeatureFlagDefinition {
  return {
    flagKey: row.flag_key,
    description: row.description,
    moneyMoving: row.money_moving,
    defaultEnabled: row.default_enabled,
    rolloutPct: Number(row.rollout_pct),
    updatedBy: row.updated_by,
    updatedAt:
      row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

/**
 * Postgres-backed feature flag store (`022_feature_flags.sql`).
 */
export class PostgresFeatureFlagStore implements FeatureFlagStore {
  constructor(private readonly db: QueryablePool) {}

  async getFlag(flagKey: string): Promise<FeatureFlagDefinition | null> {
    const { rows } = await this.db.query<FlagDbRow>(
      `SELECT flag_key, description, money_moving, default_enabled, rollout_pct, updated_by, updated_at
       FROM feature_flags
       WHERE flag_key = $1`,
      [flagKey],
    );
    return rows[0] ? rowToDefinition(rows[0]) : null;
  }

  async listFlags(): Promise<FeatureFlagWithOverrides[]> {
    const { rows: flagRows } = await this.db.query<FlagDbRow>(
      `SELECT flag_key, description, money_moving, default_enabled, rollout_pct, updated_by, updated_at
       FROM feature_flags
       ORDER BY flag_key ASC`,
    );
    const { rows: overrideRows } = await this.db.query<OverrideDbRow>(
      `SELECT flag_key, org_id, enabled, updated_by, updated_at
       FROM feature_flag_org_overrides
       ORDER BY flag_key ASC, org_id ASC`,
    );

    const overridesByFlag = new Map<string, Record<string, boolean>>();
    for (const ov of overrideRows) {
      let map = overridesByFlag.get(ov.flag_key);
      if (!map) {
        map = {};
        overridesByFlag.set(ov.flag_key, map);
      }
      map[ov.org_id] = ov.enabled;
    }

    return flagRows.map((row) => ({
      ...rowToDefinition(row),
      orgOverrides: overridesByFlag.get(row.flag_key) ?? {},
    }));
  }

  async getOrgOverride(flagKey: string, orgId: string): Promise<boolean | null> {
    const { rows } = await this.db.query<{ enabled: boolean }>(
      `SELECT enabled
       FROM feature_flag_org_overrides
       WHERE flag_key = $1 AND org_id = $2`,
      [flagKey, orgId.trim()],
    );
    return rows[0] ? rows[0].enabled : null;
  }

  async getAllOrgOverrides(orgId: string): Promise<Record<string, boolean>> {
    const { rows } = await this.db.query<{ flag_key: string; enabled: boolean }>(
      `SELECT flag_key, enabled
       FROM feature_flag_org_overrides
       WHERE org_id = $1`,
      [orgId.trim()],
    );
    const result: Record<string, boolean> = {};
    for (const row of rows) {
      result[row.flag_key] = row.enabled;
    }
    return result;
  }

  async upsertFlag(input: UpsertFeatureFlagInput): Promise<FeatureFlagDefinition> {
    const existing = await this.getFlag(input.flagKey);
    const moneyMoving = input.moneyMoving ?? existing?.moneyMoving ?? true;
    const defaultEnabled = input.defaultEnabled ?? existing?.defaultEnabled ?? false;
    const rolloutPct = input.rolloutPct ?? existing?.rolloutPct ?? 0;
    const description = input.description ?? existing?.description ?? "";

    validateFlagSafety({
      flagKey: input.flagKey,
      moneyMoving,
      defaultEnabled,
      rolloutPct,
    });

    const { rows } = await this.db.query<FlagDbRow>(
      `INSERT INTO feature_flags (flag_key, description, money_moving, default_enabled, rollout_pct, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (flag_key) DO UPDATE SET
         description     = EXCLUDED.description,
         money_moving    = EXCLUDED.money_moving,
         default_enabled = EXCLUDED.default_enabled,
         rollout_pct     = EXCLUDED.rollout_pct,
         updated_by      = EXCLUDED.updated_by,
         updated_at      = now()
       RETURNING flag_key, description, money_moving, default_enabled, rollout_pct, updated_by, updated_at`,
      [input.flagKey, description, moneyMoving, defaultEnabled, rolloutPct, input.updatedBy ?? null],
    );
    return rowToDefinition(rows[0]!);
  }

  async setOrgOverride(
    flagKey: string,
    orgId: string,
    enabled: boolean,
    updatedBy: string | null = null,
  ): Promise<FeatureFlagOrgOverride> {
    const trimmedOrg = orgId.trim();
    if (!trimmedOrg) {
      throw new Error("orgId must be non-empty");
    }
    const existing = await this.getFlag(flagKey);
    if (!existing) {
      throw new Error(`Unknown feature flag '${flagKey}'`);
    }
    const { rows } = await this.db.query<OverrideDbRow>(
      `INSERT INTO feature_flag_org_overrides (flag_key, org_id, enabled, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (flag_key, org_id) DO UPDATE SET
         enabled    = EXCLUDED.enabled,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       RETURNING flag_key, org_id, enabled, updated_by, updated_at`,
      [flagKey, trimmedOrg, enabled, updatedBy],
    );
    const row = rows[0]!;
    return {
      flagKey: row.flag_key,
      orgId: row.org_id,
      enabled: row.enabled,
      updatedBy: row.updated_by,
      updatedAt:
        row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    };
  }

  async deleteOrgOverride(flagKey: string, orgId: string): Promise<boolean> {
    const res = await this.db.query(
      `DELETE FROM feature_flag_org_overrides WHERE flag_key = $1 AND org_id = $2`,
      [flagKey, orgId.trim()],
    );
    return (res.rowCount ?? 0) > 0;
  }
}

/**
 * Server-side Feature Flag SDK for API routes and background jobs (#625).
 */
export class FeatureFlagSdk {
  constructor(private readonly store: FeatureFlagStore) {}

  async evaluate(flagKey: string, orgId?: string | null): Promise<FlagEvaluationResult> {
    const definition = await this.store.getFlag(flagKey);
    if (!definition) {
      return {
        flagKey,
        enabled: false,
        reason: "unknown_flag",
        moneyMoving: true,
      };
    }
    const normalizedOrg = typeof orgId === "string" ? orgId.trim() : "";
    const override = normalizedOrg
      ? await this.store.getOrgOverride(flagKey, normalizedOrg)
      : null;
    return evaluateFlag(definition, override, normalizedOrg || undefined);
  }

  async isEnabled(flagKey: string, orgId?: string | null): Promise<boolean> {
    const result = await this.evaluate(flagKey, orgId);
    return result.enabled;
  }

  async evaluateAll(orgId?: string | null): Promise<Record<string, FlagEvaluationResult>> {
    const flags = await this.store.listFlags();
    const normalizedOrg = typeof orgId === "string" ? orgId.trim() : "";
    const evaluated: Record<string, FlagEvaluationResult> = {};
    for (const def of flags) {
      const override =
        normalizedOrg && Object.prototype.hasOwnProperty.call(def.orgOverrides, normalizedOrg)
          ? def.orgOverrides[normalizedOrg]
          : null;
      evaluated[def.flagKey] = evaluateFlag(def, override, normalizedOrg || undefined);
    }
    return evaluated;
  }

  /**
   * Fastify `preHandler` guard that fails closed (HTTP 403) when a staged
   * capability is disabled for the requesting organisation.
   */
  requireFlag(
    flagKey: string,
    resolveOrgId: (req: FastifyRequest) => string | undefined = (req) => {
      const header = req.headers["x-org-id"];
      if (typeof header === "string" && header.trim()) return header.trim();
      const query = req.query as Record<string, unknown> | undefined;
      if (typeof query?.orgId === "string" && query.orgId.trim()) return query.orgId.trim();
      return undefined;
    },
  ) {
    return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
      const orgId = resolveOrgId(req);
      const evaluation = await this.evaluate(flagKey, orgId);
      if (!evaluation.enabled) {
        await reply.code(403).send({
          error: "FEATURE_DISABLED",
          message: `Feature '${flagKey}' is not enabled for this organisation.`,
          flag: flagKey,
          reason: evaluation.reason,
        });
      }
    };
  }
}
