import { useEffect, useState } from "react";

/** Mirrors api/src/stats.ts's `ImpactStats` (GET /stats, issue #577). */
export interface ImpactStats {
  network: "testnet" | "mainnet" | "other";
  generatedAt: string;
  commitments: { total: number; active: number; settled: number; ended: number; unreadable: number };
  volume: { token: string; committed: string; settled: string; paidToCooperatives: string }[];
  paymentsToMembers: null;
  payout: { medianSecs: number | null; sampleSize: number };
}

export type ImpactStatsState =
  | { kind: "unconfigured" }
  | { kind: "loading" }
  | { kind: "ready"; stats: ImpactStats }
  | { kind: "unavailable" };

function isImpactStats(value: unknown): value is ImpactStats {
  const v = value as Partial<ImpactStats> | null;
  return (
    !!v &&
    (v.network === "testnet" || v.network === "mainnet" || v.network === "other") &&
    typeof v.generatedAt === "string" &&
    typeof v.commitments?.total === "number" &&
    Array.isArray(v.volume) &&
    typeof v.payout?.sampleSize === "number"
  );
}

/**
 * Reads one API instance's `GET /stats`. The API recomputes at most daily,
 * so this reads once per page view, no polling. Same degrade-quietly rule as
 * `useLiveStatus`: no URL configured, or any failure, never breaks the page.
 * A response for a different network than `expected` is treated as
 * unavailable, so testnet figures can't be shown as mainnet's by a
 * misconfigured URL.
 */
export function useImpactStats(apiUrl: string | undefined, expected: ImpactStats["network"]): ImpactStatsState {
  const [loaded, setLoaded] = useState<{ url: string; state: ImpactStatsState } | null>(null);

  useEffect(() => {
    if (!apiUrl) return;
    let cancelled = false;
    fetch(`${apiUrl}/stats`)
      .then(async (res): Promise<ImpactStatsState> => {
        if (!res.ok) return { kind: "unavailable" };
        const body: unknown = await res.json();
        return isImpactStats(body) && body.network === expected ? { kind: "ready", stats: body } : { kind: "unavailable" };
      })
      .catch((): ImpactStatsState => ({ kind: "unavailable" }))
      .then((state) => {
        if (!cancelled) setLoaded({ url: apiUrl, state });
      });
    return () => {
      cancelled = true;
    };
  }, [apiUrl, expected]);

  if (!apiUrl) return { kind: "unconfigured" };
  return loaded?.url === apiUrl ? loaded.state : { kind: "loading" };
}
