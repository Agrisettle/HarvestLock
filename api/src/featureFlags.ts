export const FEATURE_FLAG_KEYS = ["rungs", "vouchers", "sdp_payouts", "yield"] as const;

export type FeatureFlagKey = (typeof FEATURE_FLAG_KEYS)[number];

export interface FeatureFlag {
  key: string;
  description: string;
  defaultEnabled: boolean;
  moneyMoving: boolean;
  enabled: boolean;
  organisationEnabled: boolean | null;
}

export interface FeatureFlagStore {
  list(organisationId?: string): Promise<FeatureFlag[]>;
  setDefault(key: string, enabled: boolean, actorId: string): Promise<FeatureFlag>;
  setOrganisationOverride(
    key: string,
    organisationId: string,
    enabled: boolean | null,
    actorId: string,
  ): Promise<FeatureFlag>;
}

export function evaluateFeatureFlag(
  defaultEnabled: boolean | null | undefined,
  organisationEnabled: boolean | null | undefined,
): boolean {
  return organisationEnabled ?? defaultEnabled ?? false;
}
