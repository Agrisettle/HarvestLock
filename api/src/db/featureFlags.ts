import { NotFoundError } from "../errors.js";
import {
  evaluateFeatureFlag,
  type FeatureFlag,
  type FeatureFlagStore,
} from "../featureFlags.js";
import { pool } from "./pool.js";

interface FeatureFlagRow {
  key: string;
  description: string;
  default_enabled: boolean;
  money_moving: boolean;
  organisation_enabled: boolean | null;
}

function toFeatureFlag(row: FeatureFlagRow): FeatureFlag {
  return {
    key: row.key,
    description: row.description,
    defaultEnabled: row.default_enabled,
    moneyMoving: row.money_moving,
    enabled: evaluateFeatureFlag(row.default_enabled, row.organisation_enabled),
    organisationEnabled: row.organisation_enabled,
  };
}

async function list(organisationId?: string): Promise<FeatureFlag[]> {
  const { rows } = await pool.query<FeatureFlagRow>(
    `SELECT f.key, f.description, f.default_enabled, f.money_moving,
            t.enabled AS organisation_enabled
       FROM feature_flags f
       LEFT JOIN feature_flag_targets t
         ON t.flag_key = f.key AND t.organisation_id = $1
      ORDER BY f.key`,
    [organisationId ?? null],
  );
  return rows.map(toFeatureFlag);
}

async function setDefault(key: string, enabled: boolean, actorId: string): Promise<FeatureFlag> {
  const { rows } = await pool.query<FeatureFlagRow>(
    `UPDATE feature_flags
        SET default_enabled = $2, updated_at = now(), updated_by = $3
      WHERE key = $1
      RETURNING key, description, default_enabled, money_moving, NULL::boolean AS organisation_enabled`,
    [key, enabled, actorId],
  );
  const row = rows[0];
  if (!row) throw new NotFoundError(`feature flag '${key}' was not found`);
  return toFeatureFlag(row);
}

async function setOrganisationOverride(
  key: string,
  organisationId: string,
  enabled: boolean | null,
  actorId: string,
): Promise<FeatureFlag> {
  const flagExists = await pool.query("SELECT 1 FROM feature_flags WHERE key = $1", [key]);
  if (flagExists.rowCount === 0) throw new NotFoundError(`feature flag '${key}' was not found`);
  const organisationExists = await pool.query("SELECT 1 FROM organisations WHERE id = $1", [organisationId]);
  if (organisationExists.rowCount === 0) {
    throw new NotFoundError(`organisation '${organisationId}' was not found`);
  }

  if (enabled === null) {
    await pool.query(
      "DELETE FROM feature_flag_targets WHERE flag_key = $1 AND organisation_id = $2",
      [key, organisationId],
    );
  } else {
    const result = await pool.query(
      `INSERT INTO feature_flag_targets (flag_key, organisation_id, enabled, updated_by)
       SELECT $1, id, $3, $4 FROM organisations WHERE id = $2
       ON CONFLICT (flag_key, organisation_id) DO UPDATE SET
         enabled = EXCLUDED.enabled, updated_at = now(), updated_by = EXCLUDED.updated_by
       RETURNING organisation_id`,
      [key, organisationId, enabled, actorId],
    );
    if (result.rowCount === 0) {
      throw new Error(`feature flag target for '${key}' and '${organisationId}' was not saved`);
    }
  }

  const flags = await list(organisationId);
  const flag = flags.find((item) => item.key === key);
  if (!flag) throw new NotFoundError(`feature flag '${key}' was not found`);
  return flag;
}

export const postgresFeatureFlagStore: FeatureFlagStore = {
  list,
  setDefault,
  setOrganisationOverride,
};
