import { useEffect, useState } from "react";
import { useI18n } from "../i18n";

const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:3000";

export interface PartyStanding {
  address: string;
  strike_count: number;
  barred: boolean;
  barred_reason: string | null;
  barred_at: string | null;
  seasons_completed?: number;
  on_time_rate?: number;
}

export interface StandingBadgeProps {
  address: string;
  fetchStanding?: (address: string) => Promise<PartyStanding>;
}

async function fetchStandingFromApi(address: string): Promise<PartyStanding> {
  const res = await fetch(`${API_URL}/v1/parties/${encodeURIComponent(address)}/standing`);
  if (!res.ok) throw new Error(`Failed to fetch standing: ${res.status}`);
  return res.json() as Promise<PartyStanding>;
}

export function StandingBadge({ address, fetchStanding }: StandingBadgeProps) {
  const { t, tPlural } = useI18n();
  const [standing, setStanding] = useState<PartyStanding | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!address) return;
    let cancelled = false;
    const doFetch = fetchStanding ?? fetchStandingFromApi;
    doFetch(address)
      .then((data) => { if (!cancelled) setStanding(data); })
      .catch(() => { if (!cancelled) setError(true); });
    return () => { cancelled = true; };
  }, [address, fetchStanding]);

  if (error || !standing) return null;

  if (standing.barred) {
    return (
      <span
        className="standing-badge standing-badge--barred"
        role="status"
        aria-label={t("standing.barredLabel", { address, reason: standing.barred_reason ?? "" })}
        title={t("standing.barredTitle", { reason: standing.barred_reason ?? "" })}
      >
        {t("standing.barred")}
      </span>
    );
  }

  const strikesText =
    standing.strike_count === 0 ? t("standing.good") : tPlural("standing.strikes", standing.strike_count);

  return (
    <span
      className="standing-badge standing-badge--good"
      role="status"
      aria-label={t("standing.strikesLabel", { strikes: strikesText })}
    >
      {strikesText}
    </span>
  );
}
