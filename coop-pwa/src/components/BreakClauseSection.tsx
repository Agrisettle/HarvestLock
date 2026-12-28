import { useEffect, useState } from "react";
import { formatTokenAmount } from "../amount";
import {
  breakPenaltyMatches,
  validateBreakReason,
  MIN_BREAK_REASON_LENGTH,
  type BreakClauseTerms,
} from "../../../packages/core/src/breakClause";
import { exitBreakClause, getBreakClause } from "../api";
import { useI18n } from "../i18n";

/**
 * Break-clause exit (#628). Shown only while the contract allows the break.
 * It states the exact penalty, checks it against the contract calculation,
 * asks for a typed reason, and the API notifies the counterparty on exit.
 */
export function BreakClauseSection({
  contractId,
  walletAddress,
  onExited,
}: {
  contractId: string;
  walletAddress: string | null;
  onExited: () => void;
}) {
  const { t } = useI18n();
  const [terms, setTerms] = useState<BreakClauseTerms | null>(null);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getBreakClause(contractId)
      .then((res) => live && setTerms(res.terms))
      .catch(() => live && setTerms(null));
    return () => {
      live = false;
    };
  }, [contractId]);

  if (!walletAddress || !terms?.available) return null;

  const consistent = breakPenaltyMatches(terms);
  const reasonError = reason ? validateBreakReason(reason) : null;
  const canConfirm = consistent && !busy && validateBreakReason(reason) === null;

  function confirm() {
    setBusy(true);
    setError(null);
    exitBreakClause(contractId, { party: walletAddress!, reason: reason.trim() })
      .then(() => {
        setOpen(false);
        onExited();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  return (
    <div className="break-section" aria-label={t("break.region")}>
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      <p className="break-penalty" data-testid="break-penalty">
        {t("break.penalty", {
          penalty: formatTokenAmount(terms.penalty),
          percent: String(terms.penaltyBps / 100),
          base: formatTokenAmount(terms.base),
        })}
        {terms.expiresAt ? ` ${t("break.until", { date: new Date(terms.expiresAt).toLocaleDateString() })}` : ""}
      </p>
      {!consistent && (
        <p className="error-banner" role="alert">
          {t("break.mismatch")}
        </p>
      )}
      {!open ? (
        <button type="button" className="action-button secondary" disabled={!consistent} onClick={() => setOpen(true)}>
          {t("break.exit")}
        </button>
      ) : (
        <div className="break-confirm">
          <label>
            {t("break.reasonLabel")}
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} aria-label={t("break.reasonAria")} />
          </label>
          {reasonError && <p role="alert">{t("break.reasonShort", { min: String(MIN_BREAK_REASON_LENGTH) })}</p>}
          <button type="button" className="action-button" disabled={!canConfirm} aria-busy={busy} onClick={confirm}>
            {busy ? t("break.exiting") : t("break.confirm", { penalty: formatTokenAmount(terms.penalty) })}
          </button>
          <button type="button" className="action-button secondary" disabled={busy} onClick={() => setOpen(false)}>
            {t("break.keep")}
          </button>
        </div>
      )}
    </div>
  );
}
