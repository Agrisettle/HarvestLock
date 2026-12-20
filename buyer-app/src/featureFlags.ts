/**
 * Frontend Feature Flag SDK for HarvestLock apps (#625).
 *
 * Fetches evaluated flags from `GET /feature-flags?orgId=...` and fails closed
 * (`false`) for any unknown or un-fetched money-moving capability.
 */

export interface EvaluatedFeatureFlag {
  flagKey: string;
  enabled: boolean;
  reason: "unknown_flag" | "org_override" | "rollout_pct" | "default";
  moneyMoving: boolean;
}

export type EvaluatedFlagMap = Record<string, EvaluatedFeatureFlag>;

export interface AdminFeatureFlag {
  flagKey: string;
  description: string;
  moneyMoving: boolean;
  defaultEnabled: boolean;
  rolloutPct: number;
  updatedBy: string | null;
  updatedAt: string;
  orgOverrides: Record<string, boolean>;
}

export interface FeatureFlagClientOptions {
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

const DEFAULT_API_URL: string =
  (import.meta.env.VITE_API_URL as string | undefined) ?? "http://localhost:3000";

export interface FeatureFlagClient {
  loadFlags(orgId?: string | null): Promise<EvaluatedFlagMap>;
  isEnabled(flagKey: string): boolean;
  getSnapshot(): EvaluatedFlagMap;
}

export function createFeatureFlagClient(
  options: FeatureFlagClientOptions = {},
): FeatureFlagClient {
  const baseUrl = (options.apiBaseUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
  const fetcher = options.fetchImpl ?? fetch;
  let snapshot: EvaluatedFlagMap = {};

  return {
    async loadFlags(orgId?: string | null): Promise<EvaluatedFlagMap> {
      const qs = orgId && orgId.trim() ? `?orgId=${encodeURIComponent(orgId.trim())}` : "";
      try {
        const res = await fetcher(`${baseUrl}/feature-flags${qs}`);
        if (!res.ok) {
          snapshot = {};
          return snapshot;
        }
        const data = (await res.json()) as { flags?: EvaluatedFlagMap };
        snapshot = data.flags ?? {};
        return snapshot;
      } catch {
        // Fail closed on network failure: all money-moving flags default to off.
        snapshot = {};
        return snapshot;
      }
    },
    isEnabled(flagKey: string): boolean {
      return snapshot[flagKey]?.enabled === true;
    },
    getSnapshot(): EvaluatedFlagMap {
      return { ...snapshot };
    },
  };
}

export async function listAdminFeatureFlags(
  adminToken: string,
  options: { apiBaseUrl?: string; role?: string; fetchImpl?: typeof fetch } = {},
): Promise<AdminFeatureFlag[]> {
  const baseUrl = (options.apiBaseUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
  const fetcher = options.fetchImpl ?? fetch;
  const res = await fetcher(`${baseUrl}/admin/feature-flags`, {
    headers: {
      "x-admin-token": adminToken,
      "x-admin-role": options.role ?? "operator",
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to load feature flags (${res.status})`);
  }
  const body = (await res.json()) as { items: AdminFeatureFlag[] };
  return body.items;
}

export async function updateAdminFeatureFlagRollout(
  adminToken: string,
  flagKey: string,
  rolloutPct: number,
  options: { apiBaseUrl?: string; role?: string; actor?: string; fetchImpl?: typeof fetch } = {},
): Promise<AdminFeatureFlag> {
  const baseUrl = (options.apiBaseUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
  const fetcher = options.fetchImpl ?? fetch;
  const res = await fetcher(`${baseUrl}/admin/feature-flags/${encodeURIComponent(flagKey)}`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "x-admin-token": adminToken,
      "x-admin-role": options.role ?? "operator",
      ...(options.actor ? { "x-admin-actor": options.actor } : {}),
    },
    body: JSON.stringify({ rolloutPct }),
  });
  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Failed to update flag ${flagKey}: ${errBody}`);
  }
  const body = (await res.json()) as { flag: AdminFeatureFlag };
  return body.flag;
}

export async function setAdminOrgFlagOverride(
  adminToken: string,
  flagKey: string,
  orgId: string,
  enabled: boolean,
  options: { apiBaseUrl?: string; role?: string; actor?: string; fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const baseUrl = (options.apiBaseUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
  const fetcher = options.fetchImpl ?? fetch;
  const res = await fetcher(
    `${baseUrl}/admin/feature-flags/${encodeURIComponent(flagKey)}/orgs/${encodeURIComponent(orgId)}`,
    {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-admin-token": adminToken,
        "x-admin-role": options.role ?? "operator",
        ...(options.actor ? { "x-admin-actor": options.actor } : {}),
      },
      body: JSON.stringify({ enabled }),
    },
  );
  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Failed to set org override: ${errBody}`);
  }
}

export async function deleteAdminOrgFlagOverride(
  adminToken: string,
  flagKey: string,
  orgId: string,
  options: { apiBaseUrl?: string; role?: string; actor?: string; fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const baseUrl = (options.apiBaseUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
  const fetcher = options.fetchImpl ?? fetch;
  const res = await fetcher(
    `${baseUrl}/admin/feature-flags/${encodeURIComponent(flagKey)}/orgs/${encodeURIComponent(orgId)}`,
    {
      method: "DELETE",
      headers: {
        "x-admin-token": adminToken,
        "x-admin-role": options.role ?? "operator",
        ...(options.actor ? { "x-admin-actor": options.actor } : {}),
      },
    },
  );
  if (!res.ok) {
    const errBody = await res.text();
    throw new Error(`Failed to remove org override: ${errBody}`);
  }
}
