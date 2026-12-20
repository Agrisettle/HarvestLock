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
import { useI18n } from "../i18n";
import { signTransactionXdr } from "../wallet";

/**
 * Break-clause early exit section for the cooperative PWA (#628).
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
  /** Optional pre-loaded config (used in tests); skips fetch when provided. */
  initialConfig?: BreakClauseConfig | null;
  /** Optional deterministic unix-seconds clock for tests. */
  nowSecs?: () => number;
}) {
  const { t, intlLocale } = useI18n();
  const [config, setConfig] = useState<BreakClauseConfig | null>(initialConfig ?? null);
  const [clockSecs] = useState(() => (nowSecs ? nowSecs() : Math.floor(Date.now() / 1000)));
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
    if (initialConfig !== undefined) return;
    if (!isParty || !activeStatus) return;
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

  const effectiveConfig = initialConfig !== undefined ? config : isParty && activeStatus ? config : null;

  if (!effectiveConfig || !effectiveConfig.enabled) return null;

  const penalty = calculateBreakClausePenalty(commitment, effectiveConfig.penaltyBps);
  const availability = isBreakClauseAvailable(
    commitment,
    effectiveConfig,
    walletAddress,
    nowSecs ? nowSecs() : clockSecs,
  );
  const reasonValidation = validateBreakReason(reason);

  if (!effectiveConfig.exercised && !availability.available) {
    return null;
  }

  async function handleConfirmExit() {
    if (!effectiveConfig || !walletAddress || !availability.counterparty) return;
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
        ...effectiveConfig,
        exercised: true,
        exercisedBy: walletAddress,
        exercisedAt: new Date().toISOString(),
        reason: trimmedReason,
        txHash: submitted.hash,
      });
      setConfirmOpen(false);
      setReason("");
      setNotice(t("breakClause.notifiedStatus"));
      onBreakExercised?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const formattedPenalty = formatTokenAmount(penalty.penaltyAmount, undefined, intlLocale);

  return (
    <section className="cancel-section" aria-label={t("breakClause.ariaLabel")}>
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

      {effectiveConfig.exercised ? (
        <p className="cancel-status" role="status">
          {t("breakClause.exercisedStatus", { penalty: formattedPenalty })}
        </p>
      ) : (
        <>
          <dl className="party-grid" aria-label={t("breakClause.costAriaLabel")}>
            <div>
              <dt>{t("breakClause.penaltyLabel", { rate: formatPenaltyRate(penalty.penaltyBps) })}</dt>
              <dd data-testid="break-clause-penalty">{formattedPenalty}</dd>
            </div>
            <div>
              <dt>{t("breakClause.remainingLabel")}</dt>
              <dd data-testid="break-clause-remaining">
                {formatTokenAmount(penalty.remainingEscrow, undefined, intlLocale)}
              </dd>
            </div>
            <div>
              <dt>{t("breakClause.netLabel")}</dt>
              <dd data-testid="break-clause-net">
                {formatTokenAmount(penalty.netRemainingAfterPenalty, undefined, intlLocale)}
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
              {t("breakClause.openButton")}
            </button>
          ) : (
            <div>
              <label htmlFor={reasonId}>{t("breakClause.reasonLabel")}</label>
              <textarea
                id={reasonId}
                rows={3}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={t("breakClause.reasonPlaceholder")}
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
                  {busy ? t("breakClause.submitting") : t("breakClause.confirmButton")}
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
                  {t("breakClause.cancelButton")}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
