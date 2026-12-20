import { useCallback, useEffect, useState } from "react";
import {
  deleteAdminOrgFlagOverride,
  listAdminFeatureFlags,
  setAdminOrgFlagOverride,
  updateAdminFeatureFlagRollout,
  type AdminFeatureFlag,
} from "../featureFlags";

/**
 * Operator Admin UI for staged feature flag rollouts (#625).
 * Displays money-moving default-off safety badges, rollout percentages, and
 * per-organisation allow/deny overrides.
 */
export function FeatureFlagsAdmin({
  adminToken,
  apiBaseUrl,
  actor = "operator-ui",
}: {
  adminToken: string;
  apiBaseUrl?: string;
  actor?: string;
}) {
  const [flags, setFlags] = useState<AdminFeatureFlag[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [orgInputs, setOrgInputs] = useState<Record<string, string>>({});

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const items = await listAdminFeatureFlags(adminToken, { apiBaseUrl });
      setFlags(items);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [adminToken, apiBaseUrl]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handleRolloutChange(flagKey: string, nextPct: number) {
    setBusyKey(flagKey);
    setError(null);
    try {
      await updateAdminFeatureFlagRollout(adminToken, flagKey, nextPct, {
        apiBaseUrl,
        actor,
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSetOrg(flagKey: string, orgId: string, enabled: boolean) {
    const trimmed = orgId.trim();
    if (!trimmed) return;
    setBusyKey(`${flagKey}:${trimmed}`);
    setError(null);
    try {
      await setAdminOrgFlagOverride(adminToken, flagKey, trimmed, enabled, {
        apiBaseUrl,
        actor,
      });
      setOrgInputs((prev) => ({ ...prev, [flagKey]: "" }));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRemoveOrg(flagKey: string, orgId: string) {
    setBusyKey(`${flagKey}:${orgId}`);
    setError(null);
    try {
      await deleteAdminOrgFlagOverride(adminToken, flagKey, orgId, {
        apiBaseUrl,
        actor,
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <section className="card" aria-label="Feature flags administration">
      <h2>Feature flags (staged rollout)</h2>
      <p>
        Money-moving capabilities default to off and roll out only to explicitly targeted
        organisations or controlled percentage cohorts.
      </p>

      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {loading && (
        <p role="status" aria-live="polite">
          Loading feature flags…
        </p>
      )}

      {!loading && flags.length === 0 && (
        <p role="status">No feature flags configured.</p>
      )}

      {!loading && flags.length > 0 && (
        <div className="feature-flags-list">
          {flags.map((flag) => {
            const overrides = Object.entries(flag.orgOverrides);
            const orgInput = orgInputs[flag.flagKey] ?? "";
            return (
              <article
                key={flag.flagKey}
                className="feature-flag-card"
                aria-label={`Feature flag ${flag.flagKey}`}
              >
                <div className="feature-flag-header">
                  <div>
                    <h3>{flag.flagKey}</h3>
                    <p>{flag.description}</p>
                  </div>
                  <span className="feature-flag-badge">
                    {flag.moneyMoving ? "Money-moving · Default OFF" : "Standard"}
                  </span>
                </div>

                <div className="feature-flag-rollout">
                  <label htmlFor={`rollout-${flag.flagKey}`}>
                    Rollout percentage ({flag.rolloutPct}%)
                  </label>
                  <input
                    id={`rollout-${flag.flagKey}`}
                    type="number"
                    min={0}
                    max={100}
                    step={5}
                    defaultValue={flag.rolloutPct}
                    disabled={busyKey === flag.flagKey}
                    onBlur={(e) => {
                      const val = Number.parseInt(e.target.value, 10);
                      if (Number.isInteger(val) && val >= 0 && val <= 100 && val !== flag.rolloutPct) {
                        void handleRolloutChange(flag.flagKey, val);
                      }
                    }}
                  />
                </div>

                <div className="feature-flag-overrides">
                  <label htmlFor={`org-${flag.flagKey}`}>
                    Target organisation ID for {flag.flagKey}
                  </label>
                  <div>
                    <input
                      id={`org-${flag.flagKey}`}
                      type="text"
                      placeholder="e.g. coop-kenya-01"
                      value={orgInput}
                      onChange={(e) =>
                        setOrgInputs((prev) => ({ ...prev, [flag.flagKey]: e.target.value }))
                      }
                    />
                    <button
                      type="button"
                      disabled={!orgInput.trim() || busyKey !== null}
                      onClick={() => void handleSetOrg(flag.flagKey, orgInput, true)}
                    >
                      Enable for org
                    </button>
                    <button
                      type="button"
                      disabled={!orgInput.trim() || busyKey !== null}
                      onClick={() => void handleSetOrg(flag.flagKey, orgInput, false)}
                    >
                      Disable for org
                    </button>
                  </div>

                  {overrides.length > 0 && (
                    <ul>
                      {overrides.map(([orgId, enabled]) => (
                        <li key={orgId}>
                          <span>
                            {orgId}: <strong>{enabled ? "enabled" : "disabled"}</strong>
                          </span>
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => void handleRemoveOrg(flag.flagKey, orgId)}
                          >
                            Remove {orgId}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
