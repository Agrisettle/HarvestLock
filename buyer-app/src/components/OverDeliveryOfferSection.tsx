import { useCallback, useEffect, useState } from "react";
import {
  buildAcceptOverDeliveryTx,
  declineOverDeliveryOffer,
  getOverDeliveryOffer,
  submitTx,
  type CommitmentDetail as CommitmentDetailType,
} from "../api";
import { formatTokenAmount } from "../amount";
import {
  canAcceptOverDeliveryOffer,
  formatOfferRemainingWindow,
  isOfferExpired,
  parseOfferTimestampMs,
  type OverDeliveryOffer,
} from "../overDelivery";
import { signTransactionXdr } from "../wallet";

const deadlineFormatter = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

function formatOfferDeadline(expiresAt: string): string {
  const ms = parseOfferTimestampMs(expiresAt);
  if (!Number.isFinite(ms)) return "Unknown";
  return `${deadlineFormatter.format(new Date(ms))} UTC`;
}

function statusHeading(offer: OverDeliveryOffer, expired: boolean): string {
  if (offer.status === "accepted") return "Over-delivery offer accepted";
  if (offer.status === "declined") return "Over-delivery offer declined";
  if (expired) return "Over-delivery offer expired";
  return "Over-delivery offer — first refusal";
}

/**
 * Buyer-facing over-delivery offer notification and accept/decline flow (#621).
 *
 * When a cooperative delivers more than contracted, the buyer can inspect the
 * surplus quantity, agreed price, required on-chain top-up, and window expiry,
 * then either accept (building, signing, and submitting the on-chain top-up)
 * or decline. Expired offers are strictly blocked both in the UI and at click
 * time so an expired offer can never trigger an on-chain top-up.
 */
export function OverDeliveryOfferSection({
  commitment,
  contractId,
  walletAddress,
  onResolved,
  initialOffer,
  nowMs,
}: {
  commitment: CommitmentDetailType;
  contractId: string;
  walletAddress: string | null;
  onResolved?: () => void;
  /** Optional pre-loaded offer (used in tests/stories); skips initial fetch when provided. */
  initialOffer?: OverDeliveryOffer | null;
  /** Optional deterministic clock provider for tests. */
  nowMs?: () => number;
}) {
  const getNow = useCallback(() => (nowMs ? nowMs() : Date.now()), [nowMs]);
  const [offer, setOffer] = useState<OverDeliveryOffer | null>(initialOffer ?? null);
  const [clockMs, setClockMs] = useState<number>(() => getNow());
  const [busy, setBusy] = useState<"accept" | "decline" | null>(null);
  const [confirmingDecline, setConfirmingDecline] = useState(false);
  const [declineReason, setDeclineReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const hasSurplus = commitment.delivered_quantity > commitment.contracted_quantity;

  useEffect(() => {
    if (initialOffer !== undefined) {
      setOffer(initialOffer);
      return;
    }
    if (!hasSurplus) {
      setOffer(null);
      return;
    }
    let cancelled = false;
    getOverDeliveryOffer(contractId)
      .then((res) => {
        if (!cancelled) setOffer(res.offer);
      })
      .catch(() => {
        // Best-effort: a failed offer lookup should not block the rest of the commitment view.
      });
    return () => {
      cancelled = true;
    };
  }, [contractId, hasSurplus, initialOffer]);

  // Keep the expiry countdown fresh while an offer is open so an offer that
  // crosses its deadline while the screen is open locks immediately.
  useEffect(() => {
    if (!offer || offer.status !== "open") return;
    setClockMs(getNow());
    const id = setInterval(() => {
      setClockMs(getNow());
    }, 15_000);
    return () => clearInterval(id);
  }, [offer, getNow]);

  if (!offer) return null;

  const expired = offer.status === "open" ? isOfferExpired(offer, clockMs) : offer.status === "expired";
  const eligibility = canAcceptOverDeliveryOffer(offer, walletAddress, commitment.buyer, clockMs);
  const canDecline = eligibility.allowed;

  async function handleAccept() {
    if (!offer || !walletAddress) return;
    const currentNow = getNow();
    setClockMs(currentNow);

    // Re-check expiry and eligibility at click time so a race between the UI
    // timer and the click can never build or submit a top-up for an expired offer.
    const currentEligibility = canAcceptOverDeliveryOffer(
      offer,
      walletAddress,
      commitment.buyer,
      currentNow,
    );
    if (!currentEligibility.allowed) {
      setError(currentEligibility.reason ?? "This over-delivery offer cannot be accepted.");
      return;
    }

    setBusy("accept");
    setError(null);
    setNotice(null);
    try {
      const { xdr } = await buildAcceptOverDeliveryTx(
        contractId,
        offer.id,
        walletAddress,
        offer.topUpAmount,
      );
      const signedXdr = await signTransactionXdr(xdr, walletAddress);
      const submitted = await submitTx(signedXdr, contractId);
      setOffer({
        ...offer,
        status: "accepted",
        decidedAt: new Date(currentNow).toISOString(),
        txHash: submitted.hash,
      });
      setConfirmingDecline(false);
      setNotice("Over-delivery top-up submitted on-chain.");
      onResolved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleDecline() {
    if (!offer || !walletAddress) return;
    const currentNow = getNow();
    setClockMs(currentNow);
    const currentEligibility = canAcceptOverDeliveryOffer(
      offer,
      walletAddress,
      commitment.buyer,
      currentNow,
    );
    if (!currentEligibility.allowed) {
      setError(currentEligibility.reason ?? "This over-delivery offer can no longer be declined.");
      return;
    }

    setBusy("decline");
    setError(null);
    setNotice(null);
    try {
      const res = await declineOverDeliveryOffer(
        contractId,
        offer.id,
        walletAddress,
        declineReason,
      );
      setOffer(res.offer);
      setConfirmingDecline(false);
      setDeclineReason("");
      setNotice("Over-delivery offer declined. The cooperative may place the surplus elsewhere.");
      onResolved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section
      className={`over-delivery-section${expired ? " is-expired" : ""}`}
      aria-label="Over-delivery offer"
    >
      <div className="over-delivery-header">
        <div>
          <p className="over-delivery-eyebrow" role="status" aria-live="polite">
            {statusHeading(offer, expired)}
          </p>
          <p className="over-delivery-summary">
            The cooperative delivered <strong>{offer.deliveredQuantity.toLocaleString()}</strong> units
            against <strong>{offer.contractedQuantity.toLocaleString()}</strong> contracted (
            <strong>+{offer.surplusQuantity.toLocaleString()}</strong> surplus).
          </p>
        </div>
        <span className={`over-delivery-window${expired ? " expired" : ""}`}>
          {offer.status === "open"
            ? formatOfferRemainingWindow(offer.expiresAt, clockMs)
            : offer.status}
        </span>
      </div>

      <dl className="over-delivery-metrics">
        <div>
          <dt>Surplus quantity</dt>
          <dd>{offer.surplusQuantity.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Agreed unit price</dt>
          <dd>{formatTokenAmount(offer.agreedUnitPrice)}</dd>
        </div>
        <div>
          <dt>Required on-chain top-up</dt>
          <dd data-testid="over-delivery-topup">{formatTokenAmount(offer.topUpAmount)}</dd>
        </div>
        <div>
          <dt>Offer window closes</dt>
          <dd>{formatOfferDeadline(offer.expiresAt)}</dd>
        </div>
      </dl>

      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}

      {notice && (
        <p className="over-delivery-notice" role="status" aria-live="polite">
          {notice}
        </p>
      )}

      {!eligibility.allowed && eligibility.reason && (
        <p className="over-delivery-reason" role="status" aria-live="polite">
          {eligibility.reason}
        </p>
      )}

      {offer.status === "open" && (
        <div className="over-delivery-actions">
          <button
            type="button"
            className="action-button"
            onClick={() => void handleAccept()}
            disabled={!eligibility.allowed || busy !== null}
            aria-busy={busy === "accept"}
          >
            {busy === "accept"
              ? "Building top-up…"
              : `Accept & top up ${formatTokenAmount(offer.topUpAmount)}`}
          </button>

          {!confirmingDecline ? (
            <button
              type="button"
              className="action-button secondary"
              onClick={() => setConfirmingDecline(true)}
              disabled={!canDecline || busy !== null}
            >
              Decline offer
            </button>
          ) : (
            <div className="over-delivery-decline-box">
              <label htmlFor={`decline-reason-${offer.id}`}>
                Reason for declining (optional)
              </label>
              <input
                id={`decline-reason-${offer.id}`}
                type="text"
                value={declineReason}
                onChange={(e) => setDeclineReason(e.target.value)}
                placeholder="e.g. Storage capacity full"
                disabled={busy !== null}
              />
              <div className="over-delivery-decline-controls">
                <button
                  type="button"
                  className="action-button secondary"
                  onClick={() => void handleDecline()}
                  disabled={!canDecline || busy !== null}
                  aria-busy={busy === "decline"}
                >
                  {busy === "decline" ? "Declining…" : "Confirm decline"}
                </button>
                <button
                  type="button"
                  className="action-button secondary"
                  onClick={() => {
                    setConfirmingDecline(false);
                    setDeclineReason("");
                  }}
                  disabled={busy !== null}
                >
                  Keep offer open
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
