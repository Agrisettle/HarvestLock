import { useCallback, useEffect, useState } from "react";

export interface RpcProviderStatus {
  name: string;
  healthy: boolean;
  latencyMs: number | null;
  consecutiveFailures: number;
}

export interface HealthIncident {
  id: string;
  title: string;
  status: string;
  updatedAt: string;
  message: string;
}

export interface HealthResponse {
  ok: boolean;
  updatedAt?: string;
  checks: {
    api: "ok" | "unavailable";
    database: "ok" | "unavailable";
    rpc?: {
      status: "ok" | "degraded" | "unavailable";
      providers: RpcProviderStatus[];
    };
    sms?: {
      status: "ok" | "unconfigured" | "unavailable";
    };
  };
  incidents?: HealthIncident[];
}

export interface SystemStatusProps {
  healthUrl?: string;
  pollIntervalMs?: number;
}

export function SystemStatus({
  healthUrl = "/health",
  pollIntervalMs = 30_000,
}: SystemStatusProps) {
  const [data, setData] = useState<HealthResponse | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchHealth = useCallback(async () => {
    try {
      const res = await fetch(healthUrl);
      const json = (await res.json()) as HealthResponse;
      setData(json);
      setFetchError(null);
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : "Unable to reach health endpoint");
    } finally {
      setLoading(false);
    }
  }, [healthUrl]);

  useEffect(() => {
    void fetchHealth();
    const timer = setInterval(() => {
      void fetchHealth();
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [fetchHealth, pollIntervalMs]);

  const overallLabel = fetchError
    ? "Service Outage"
    : !data
      ? "Checking system status..."
      : data.ok
        ? "All Systems Operational"
        : "Service Outage";

  return (
    <div className="system-status" role="region" aria-label="System Status">
      <div className="system-status-header">
        <h3 data-testid="overall-status">{overallLabel}</h3>
        <button type="button" onClick={() => void fetchHealth()} disabled={loading}>
          Refresh
        </button>
      </div>

      {fetchError && (
        <p role="alert" data-testid="status-error">
          {fetchError}
        </p>
      )}

      {data && (
        <>
          <ul className="system-status-checks" role="list">
            <li>
              <span>API</span>
              <span data-testid="check-api">{data.checks.api}</span>
            </li>
            <li>
              <span>Database</span>
              <span data-testid="check-database">{data.checks.database}</span>
            </li>
            {data.checks.rpc && (
              <li>
                <span>Stellar RPC</span>
                <span data-testid="check-rpc">{data.checks.rpc.status}</span>
              </li>
            )}
            {data.checks.sms && (
              <li>
                <span>SMS Provider</span>
                <span data-testid="check-sms">{data.checks.sms.status}</span>
              </li>
            )}
          </ul>

          {data.incidents && data.incidents.length > 0 ? (
            <div className="system-status-incidents" data-testid="incidents-list">
              <h4>Incident Notes</h4>
              <ul>
                {data.incidents.map((inc) => (
                  <li key={inc.id}>
                    <strong>{inc.title}</strong> ({inc.status}): {inc.message}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p data-testid="no-incidents">No active incidents.</p>
          )}
        </>
      )}
    </div>
  );
}
