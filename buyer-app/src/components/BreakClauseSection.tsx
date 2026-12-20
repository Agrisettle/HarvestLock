import { useEffect, useId, useState } from "react";
import {
  buildExerciseBreakClauseTx,
  getBreakClause,
  notifyBreakClauseCounterparty,
  submitTx,
  type CommitmentDetail as CommitmentDetailType,
} from "../api";
import { formatTokenAmount } from "../amount";
import {
  calculateBreakClausePenalty,
  formatPenaltyRate,
  isBreakClauseAvailable,
  validateBreakReason,
  type BreakClauseConfig,
} from "../breakClause";
import { signTransactionXdr } from "../wallet";

/**
 * Break-clause early exit section for the buyer app (#628).
 * Displays the exact contract-matched penalty before confirmation, requires a
 * typed reason, submits the signed exit transaction, and notifies the
 * counterparty.
 */
export function BreakClauseSection({
  commitment,
  contractId,
  walletAddress,
  onBreakExercised,
  initialConfig,
  nowSecs,
}: {
  commitment: CommitmentDetailType;
  contractId: string;
  walletAddress: string | null;
  onBreakExercised?: () => void;
  /** Optional pre-loaded config (used in tests/stories); skips fetch when provided. */
  initialConfig?: BreakClauseConfig | null;
  /** Optional deterministic unix-seconds clock for tests. */
  nowSecs?: () => number;
}) {
  const [config, setConfig] = useState<BreakClauseConfig | null>(initialConfig ?? null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const reasonId = useId();

  const isParty =
    walletAddress !== null &&
    (walletAddress === commitment.buyer || walletAddress === commitment.cooperative);
  const activeStatus = commitment.status === "Locked" || commitment.status === "Funded";

  useEffect(() => {
    if (initialConfig !== undefined) {
      setConfig(initialConfig);
      return;
    }
    if (!isParty || !activeStatus) {
      setConfig(null);
      return;
    }
    let cancelled = false;
    getBreakClause(contractId)
      .then((res) => {
        if (!cancelled) setConfig(res.breakClause);
      })
      .catch(() => {
        // Best-effort: unavailability of break-clause endpoint must not break detail rendering.
      });
    return () => {
      cancelled = true;
    };
  }, [contractId, isParty, activeStatus, initialConfig]);

  if (!config || !config.enabled) return null;

  const penalty = calculateBreakClausePenalty(commitment, config.penaltyBps);
  const availability = isBreakClauseAvailable(
    commitment,
    config,
    walletAddress,
    nowSecs ? nowSecs() : Math.floor(Date.now() / 1000),
  );
  const reasonValidation = validateBreakReason(reason);

  if (!config.exercised && !availability.available) {
    return null;
  }

  async function handleConfirmExit() {
    if (!config || !walletAddress || !availability.counterparty) return;
    const check = validateBreakReason(reason);
    if (!check.valid) {
      setError(check.error);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const trimmedReason = reason.trim();
      const { xdr } = await buildExerciseBreakClauseTx(contractId, walletAddress, trimmedReason);
      const signedXdr = await signTransactionXdr(xdr, walletAddress);
      const submitted = await submitTx(signedXdr, contractId);

      await notifyBreakClauseCounterparty(contractId, {
        exercisedBy: walletAddress,
        counterparty: availability.counterparty,
        penaltyAmount: penalty.penaltyAmount,
        reason: trimmedReason,
        txHash: submitted.hash,
      });

      setConfig({
        ...config,
        exercised: true,
        exercisedBy: walletAddress,
        exercisedAt: new Date().toISOString(),
        reason: trimmedReason,
        txHash: submitted.hash,
      });
      setConfirmOpen(false);
      setReason("");
      setNotice("Break clause exercised and counterparty notified.");
      onBreakExercised?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="cancel-section" aria-label="Break-clause exit">
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {notice && (
        <p className="cancel-status" role="status" aria-live="polite">
          {notice}
        </p>
      )}

      {config.exercised ? (
        <p className="cancel-status" role="status">
          Break clause exercised (penalty: {formatTokenAmount(penalty.penaltyAmount)}).
        </p>
      ) : (
        <>
          <dl className="party-grid" aria-label="Break-clause exit cost">
            <div>
              <dt>Break-clause penalty ({formatPenaltyRate(penalty.penaltyBps)})</dt>
              <dd data-testid="break-clause-penalty">{formatTokenAmount(penalty.penaltyAmount)}</dd>
            </div>
            <div>
              <dt>Remaining escrow</dt>
              <dd data-testid="break-clause-remaining">
                {formatTokenAmount(penalty.remainingEscrow)}
              </dd>
            </div>
            <div>
              <dt>Net returned after penalty</dt>
              <dd data-testid="break-clause-net">
                {formatTokenAmount(penalty.netRemainingAfterPenalty)}
              </dd>
            </div>
          </dl>

          {!confirmOpen ? (
            <button
              type="button"
              className="action-button secondary"
              onClick={() => setConfirmOpen(true)}
              disabled={busy}
            >
              Exercise break clause
            </button>
          ) : (
            <div>
              <label htmlFor={reasonId}>Reason for exercising break clause (required)</label>
              <textarea
                id={reasonId}
                rows={3}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Explain why you are exiting this commitment (min 10 characters)"
                disabled={busy}
              />
              <div>
                <button
                  type="button"
                  className="action-button secondary"
                  onClick={() => void handleConfirmExit()}
                  disabled={busy || !reasonValidation.valid}
                  aria-busy={busy}
                >
                  {busy ? "Exercising break clause…" : "Confirm break-clause exit"}
                </button>
                <button
                  type="button"
                  className="action-button secondary"
                  onClick={() => {
                    setConfirmOpen(false);
                    setReason("");
                    setError(null);
                  }}
                  disabled={busy}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
