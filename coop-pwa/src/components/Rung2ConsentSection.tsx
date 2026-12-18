import { useCallback, useEffect, useState } from "react";
import type { CommitmentDetail as CommitmentDetailType, RungSettings } from "../api";
import { consentRung2, getRungSettings } from "../api";
import { useI18n } from "../i18n";

const TERMINAL_STATUSES = new Set(["Settled", "Cancelled", "Defaulted", "Forfeited"]);

export function Rung2ConsentSection({
  commitment,
  contractId,
  walletAddress,
  onUpdated,
}: {
  commitment: CommitmentDetailType;
  contractId: string;
  walletAddress: string | null;
  onUpdated?: () => void;
}) {
  const { t } = useI18n();
  const [settings, setSettings] = useState<RungSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    getRungSettings(contractId)
      .then((res) => setSettings(res))
      .catch(() => {
        // Best-effort read; don't break the rest of CommitmentDetail if API doesn't have rung-settings yet.
      });
  }, [contractId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  if (!settings) return null;

  const isCooperative = walletAddress !== null && walletAddress === commitment.cooperative;
  const isTerminal = TERMINAL_STATUSES.has(commitment.status);
  const hasNoLedger = settings.totalMembers === 0;
  const hasMissingRoutes = settings.membersMissingRoutes > 0;
  const blocked = hasNoLedger || hasMissingRoutes;

  function handleConsent() {
    if (!walletAddress || blocked) return;
    setBusy(true);
    setError(null);
    consentRung2(contractId, walletAddress, "cooperative")
      .then((updated) => {
        setSettings(updated);
        onUpdated?.();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  return (
    <section className="rung-section" aria-labelledby="coop-rung2-heading">
      <h3 id="coop-rung2-heading">{t("rung2.heading")}</h3>
      <p className="rung-description">{t("rung2.description")}</p>

      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {settings.transparencyRung === 3 && (
        <p className="rung-status" role="status">
          {t("rung3.summary", {
            margin: (settings.coopMarginBps / 100).toFixed(2),
            bps: settings.coopMarginBps,
            memberPct: ((10_000 - settings.coopMarginBps) / 100).toFixed(2),
          })}
        </p>
      )}

      {settings.transparencyRung !== 3 && (
        <>
          {hasNoLedger && (
            <p className="rung-blocked" role="status">
              {t("rung2.blockingNoLedger")}
            </p>
          )}
          {!hasNoLedger && hasMissingRoutes && (
            <p className="rung-blocked" role="status">
              {t("rung2.blockingMissing", { count: settings.membersMissingRoutes })}
            </p>
          )}
          {!blocked && (
            <p className="rung-ready" role="status">
              {t("rung2.routesReady", { count: settings.membersWithRoutes })}
            </p>
          )}

          {settings.rung2Active ? (
            <p className="rung-status" role="status">
              {t("rung2.active")}
            </p>
          ) : settings.rung2CoopConsented ? (
            <p className="rung-status" role="status">
              {t("rung2.waitingBuyer")}
            </p>
          ) : (
            <p className="rung-status">{t("rung2.statusRung1")}</p>
          )}

          {isCooperative && !isTerminal && !settings.rung2CoopConsented && (
            <button
              type="button"
              className="action-button secondary"
              onClick={handleConsent}
              disabled={busy || blocked}
              aria-busy={busy}
            >
              {busy ? t("rung2.signing") : t("rung2.enableAndSign")}
            </button>
          )}
        </>
      )}
    </section>
  );
}
