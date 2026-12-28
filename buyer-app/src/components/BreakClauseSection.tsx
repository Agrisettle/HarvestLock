import { useEffect, useState } from "react";
import { formatTokenAmount } from "../amount";
import {
  breakPenaltyMatches,
  validateBreakReason,
  type BreakClauseTerms,
} from "../../../packages/core/src/breakClause";
import { exitBreakClause, getBreakClause } from "../api";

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
    <div className="break-section" aria-label="Break clause">
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      <p className="break-penalty" data-testid="break-penalty">
        Exiting early costs {formatTokenAmount(terms.penalty)} ({terms.penaltyBps / 100}% of{" "}
        {formatTokenAmount(terms.base)}).
        {terms.expiresAt ? ` Available until ${new Date(terms.expiresAt).toLocaleDateString()}.` : ""}
      </p>
      {!consistent && (
        <p className="error-banner" role="alert">
          The quoted penalty does not match the contract calculation, so exit is disabled. Reload and try again.
        </p>
      )}
      {!open ? (
        <button type="button" className="action-button secondary" disabled={!consistent} onClick={() => setOpen(true)}>
          Exit this commitment early
        </button>
      ) : (
        <div className="break-confirm">
          <label>
            Why are you exiting? The other party will be told.
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} aria-label="Reason for exit" />
          </label>
          {reasonError && <p role="alert">{reasonError}</p>}
          <button type="button" className="action-button" disabled={!canConfirm} aria-busy={busy} onClick={confirm}>
            {busy ? "Exiting…" : `Confirm exit and pay ${formatTokenAmount(terms.penalty)}`}
          </button>
          <button type="button" className="action-button secondary" disabled={busy} onClick={() => setOpen(false)}>
            Keep the commitment
          </button>
        </div>
      )}
    </div>
  );
}
