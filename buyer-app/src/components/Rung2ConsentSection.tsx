import { useCallback, useEffect, useState } from "react";
import type { CommitmentDetail as CommitmentDetailType, RungSettings } from "../api";
import { consentRung2, getRungSettings } from "../api";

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
  const [settings, setSettings] = useState<RungSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    getRungSettings(contractId)
      .then((res) => setSettings(res))
      .catch(() => {
        // Best-effort read; don't break CommitmentDetail if API doesn't expose rung-settings yet.
      });
  }, [contractId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  if (!settings) return null;

  const isBuyer = walletAddress !== null && walletAddress === commitment.buyer;
  const isTerminal = TERMINAL_STATUSES.has(commitment.status);
  const hasNoLedger = settings.totalMembers === 0;
  const hasMissingRoutes = settings.membersMissingRoutes > 0;
  const blocked = hasNoLedger || hasMissingRoutes;

  function handleAccept() {
    if (!walletAddress || blocked) return;
    setBusy(true);
    setError(null);
    consentRung2(contractId, walletAddress, "buyer")
      .then((updated) => {
        setSettings(updated);
        onUpdated?.();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  if (settings.transparencyRung === 3) {
    const marginPct = (settings.coopMarginBps / 100).toFixed(2);
    const memberPct = ((10_000 - settings.coopMarginBps) / 100).toFixed(2);
    return (
      <section className="rung-section" aria-labelledby="buyer-rung3-heading">
        <h3 id="buyer-rung3-heading">Rung 3 Margin Sharing</h3>
        <p className="rung-status" role="status">
          Direct-by-default payouts active: cooperative service margin is {marginPct}% ({settings.coopMarginBps} bps);
          remaining {memberPct}% flows directly to members.
        </p>
      </section>
    );
  }

  if (settings.transparencyRung === 1 && !settings.rung2CoopConsented) {
    return null;
  }

  return (
    <section className="rung-section" aria-labelledby="buyer-rung2-heading">
      <h3 id="buyer-rung2-heading">Rung 2 Direct Member Payouts</h3>

      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {hasNoLedger && (
        <p className="rung-blocked" role="status">
          Blocked: no member allocation ledger is recorded yet.
        </p>
      )}
      {!hasNoLedger && hasMissingRoutes && (
        <p className="rung-blocked" role="status">
          Blocked: {settings.membersMissingRoutes} member(s) lack a payout route.
        </p>
      )}
      {!blocked && (
        <p className="rung-ready" role="status">
          All {settings.membersWithRoutes} member payout route(s) verified.
        </p>
      )}

      {settings.rung2Active ? (
        <p className="rung-status" role="status">
          Rung 2 Active — both parties consented; allocation is payout-bearing.
        </p>
      ) : settings.rung2CoopConsented ? (
        <p className="rung-status" role="status">
          The cooperative has enabled Rung 2 direct member payouts. Accept this change so the allocation becomes
          payout-bearing.
        </p>
      ) : null}

      {isBuyer && !isTerminal && settings.rung2CoopConsented && !settings.rung2BuyerConsented && (
        <button
          type="button"
          className="action-button secondary"
          onClick={handleAccept}
          disabled={busy || blocked}
          aria-busy={busy}
        >
          {busy ? "Accepting…" : "Accept Rung 2 direct payouts"}
        </button>
      )}
    </section>
  );
}
