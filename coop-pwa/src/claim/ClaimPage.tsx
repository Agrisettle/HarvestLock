import { useCallback, useEffect, useState } from "react";
import {
  CLAIM_LOCALES,
  claimT,
  detectClaimLocale,
  type ClaimKey,
  type ClaimLocale,
} from "./claimI18n";
import { PullClaimSection } from "./PullClaimSection";

const API_URL: string =
  (import.meta.env.VITE_API_URL as string | undefined) ?? "http://localhost:3000";

export interface ClaimData {
  token: string;
  contractId: string;
  tranche: "advance1" | "advance2" | "remainder";
  amount: string;
  status: string;
  choice: "cash_out" | "keep" | null;
  expiresAt: string;
  commitment: {
    contractId: string;
    status: string;
    totalAmount: string;
    createdAt: string;
  };
}

export function tokenFromLocation(location: Pick<Location, "search" | "pathname"> = window.location): string {
  const fromQuery = new URLSearchParams(location.search).get("token");
  if (fromQuery) return fromQuery.trim();
  const match = location.pathname.match(/\/claim\/([a-f0-9]{32,128})/i);
  return match?.[1] ?? "";
}

export function contractIdFromLocation(location: Pick<Location, "search"> = window.location): string {
  return (new URLSearchParams(location.search).get("contractId") ?? "").trim();
}

function trancheLabel(t: (key: ClaimKey) => string, tranche: ClaimData["tranche"]): string {
  return tranche === "advance1"
    ? t("tranche.advance1")
    : tranche === "advance2"
      ? t("tranche.advance2")
      : t("tranche.remainder");
}

async function errorMessage(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { message?: string; error?: string };
    return body.message ?? body.error ?? fallback;
  } catch {
    return fallback;
  }
}

export function ClaimPage({
  token,
  apiBaseUrl = API_URL,
  mode,
  contractId,
}: {
  token?: string;
  apiBaseUrl?: string;
  mode?: "invite" | "pull";
  contractId?: string;
}) {
  const resolvedToken = token ?? tokenFromLocation();
  const isPullMode = mode === "pull" || (mode !== "invite" && !resolvedToken);
  const resolvedContractId = contractId ?? contractIdFromLocation();
  const [locale, setLocale] = useState<ClaimLocale>(() => detectClaimLocale(navigator.language));
  const [claim, setClaim] = useState<ClaimData | null>(null);
  const [loading, setLoading] = useState(!isPullMode);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const t = useCallback((key: ClaimKey) => claimT(locale, key), [locale]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const load = useCallback(async () => {
    if (isPullMode) return;
    if (!resolvedToken) {
      setLoading(false);
      setError(t("invalidToken"));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${apiBaseUrl}/payouts/claim/${encodeURIComponent(resolvedToken)}`);
      if (!res.ok) throw new Error(await errorMessage(res, t("errorLoad")));
      const data = (await res.json()) as { claim: ClaimData };
      setClaim(data.claim);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("errorLoad"));
    } finally {
      setLoading(false);
    }
  }, [apiBaseUrl, isPullMode, resolvedToken, t]);

  useEffect(() => {
    if (!isPullMode) {
      void load();
    }
  }, [isPullMode, load]);

  async function choose(choice: "cash_out" | "keep") {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`${apiBaseUrl}/payouts/claim/${encodeURIComponent(resolvedToken)}/choice`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ choice }),
      });
      if (!res.ok) throw new Error(await errorMessage(res, t("errorChoice")));
      const data = (await res.json()) as { claim: ClaimData };
      setClaim(data.claim);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("errorChoice"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="claim-page">
      <header className="claim-header">
        <div>
          <h1>{t("title")}</h1>
          <p className="claim-subtitle">{t("subtitle")}</p>
        </div>
        <label className="claim-language">
          <span className="sr-only">{t("languageLabel")}</span>
          <select
            aria-label={t("languageLabel")}
            value={locale}
            onChange={(e) => setLocale(e.target.value as ClaimLocale)}
          >
            {CLAIM_LOCALES.map((l) => (
              <option key={l.code} value={l.code}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
      </header>

      {isPullMode && (
        <PullClaimSection
          locale={locale}
          apiBaseUrl={apiBaseUrl}
          initialContractId={resolvedContractId}
        />
      )}

      {!isPullMode && loading && (
        <p className="claim-status" role="status">
          {t("loading")}
        </p>
      )}

      {!isPullMode && error && (
        <div className="claim-error" role="alert">
          <p>{error}</p>
          {resolvedToken && (
            <button type="button" onClick={() => void load()} disabled={loading}>
              {t("retry")}
            </button>
          )}
        </div>
      )}

      {!isPullMode && claim && !loading && (
        <section className="claim-card" aria-label={t("amountLabel")}>
          <p className="claim-amount-label">{t("amountLabel")}</p>
          <p className="claim-amount" data-testid="claim-amount">
            {claim.amount}
          </p>

          <dl className="claim-details">
            <div>
              <dt>{t("trancheLabel")}</dt>
              <dd>{trancheLabel(t, claim.tranche)}</dd>
            </div>
            <div>
              <dt>{t("commitmentLabel")}</dt>
              <dd className="claim-mono">{claim.commitment.contractId}</dd>
            </div>
            <div>
              <dt>{t("statusLabel")}</dt>
              <dd>{claim.commitment.status}</dd>
            </div>
            <div>
              <dt>{t("createdLabel")}</dt>
              <dd>{new Date(claim.commitment.createdAt).toLocaleDateString(locale)}</dd>
            </div>
          </dl>

          {claim.choice ? (
            <p className="claim-chosen" role="status">
              {claim.choice === "cash_out" ? t("chosenCash") : t("chosenKeep")}
            </p>
          ) : (
            <div className="claim-choice">
              <p className="claim-prompt">{t("choicePrompt")}</p>
              <button type="button" disabled={saving} onClick={() => void choose("cash_out")}>
                <strong>{t("cashOut")}</strong>
                <span>{t("cashOutHint")}</span>
              </button>
              <button type="button" disabled={saving} onClick={() => void choose("keep")}>
                <strong>{t("keep")}</strong>
                <span>{t("keepHint")}</span>
              </button>
            </div>
          )}
        </section>
      )}
    </main>
  );
}
