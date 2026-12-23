import { useCallback, useEffect, useState } from "react";
import type { CommitmentDetail as CommitmentDetailType, OverDeliveryOffer } from "../api";
import { acceptOverDeliveryOffer, declineOverDeliveryOffer, getOverDeliveryOffer, submitTx } from "../api";
import { formatTokenAmount } from "../amount";
import { canRespondToOffer, effectiveOfferStatus, formatOfferQuantity } from "../overDelivery";
import { signTransactionXdr } from "../wallet";

/**
 * Issue #621: shows the buyer a first-refusal offer on surplus delivered
 * quantity. Accepting builds and submits the on-chain top-up through the
 * buyer's wallet; declining records the refusal. Expired offers render read-
 * only and their Accept button is disabled, matching the API's 409 guard.
 */
export function OverDeliveryOfferSection({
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
  const [offer, setOffer] = useState<OverDeliveryOffer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // Over-delivery offers exist only after the warehouse has confirmed a
  // delivery, so no request is made on earlier lifecycle states.
  const isBuyer =
    walletAddress !== null && walletAddress === commitment.buyer && commitment.status === "Delivered";

  const refresh = useCallback(() => {
    if (!isBuyer) {
      setOffer(null);
      return;
    }
    getOverDeliveryOffer(contractId)
      .then((res) => {
        setOffer(res.offer);
        setNow(Date.now());
      })
      .catch(() => {
        // Best-effort poll: a missing offer endpoint must not break the page.
      });
  }, [contractId, isBuyer]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    if (!offer || offer.status !== "pending") return;
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [offer]);

  if (!isBuyer || !offer) return null;

  const status = effectiveOfferStatus(offer, now);
  const canRespond = canRespondToOffer(offer, now);

  function handleAccept() {
    if (!walletAddress || !offer || !canRespond) return;
    setBusy(true);
    setError(null);
    acceptOverDeliveryOffer(contractId, offer.id, walletAddress)
      .then(({ xdr, offer: accepted }) =>
        signTransactionXdr(xdr, walletAddress!).then((signedXdr) => submitTx(signedXdr, contractId)).then(() => {
          setOffer(accepted);
          onUpdated?.();
        }),
      )
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  function handleDecline() {
    if (!walletAddress || !offer || !canRespond) return;
    setBusy(true);
    setError(null);
    declineOverDeliveryOffer(contractId, offer.id, walletAddress)
      .then(({ offer: declined }) => {
        setOffer(declined);
        onUpdated?.();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  return (
    <section className="over-delivery-section" aria-label="Over-delivery offer">
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      <h3>Surplus delivery offer</h3>
      <p>
        The cooperative delivered more than contracted. You have first refusal on{" "}
        <strong>{formatOfferQuantity(offer.quantity)}</strong> at the agreed unit price for a total top-up of{" "}
        <strong>{formatTokenAmount(offer.total_amount)}</strong>.
      </p>
      {status === "pending" && (
        <p className="over-delivery-status" role="status" aria-live="polite">
          Offer expires {new Date(offer.expires_at).toUTCString()}.
        </p>
      )}
      {status === "expired" && (
        <p className="over-delivery-status" role="status" aria-live="polite">
          This offer has expired and can no longer be accepted.
        </p>
      )}
      {status === "accepted" && (
        <p className="over-delivery-status" role="status" aria-live="polite">
          Offer accepted — the top-up transaction was submitted.
        </p>
      )}
      {status === "declined" && (
        <p className="over-delivery-status" role="status" aria-live="polite">
          Offer declined. The surplus is released back to the cooperative.
        </p>
      )}
      {status === "pending" && (
        <div className="over-delivery-actions">
          <button
            type="button"
            className="action-button"
            onClick={handleAccept}
            disabled={busy || !canRespond}
            aria-busy={busy}
          >
            {busy ? "Accepting…" : "Accept offer"}
          </button>
          <button
            type="button"
            className="action-button secondary"
            onClick={handleDecline}
            disabled={busy || !canRespond}
            aria-busy={busy}
          >
            {busy ? "Declining…" : "Decline offer"}
          </button>
        </div>
      )}
    </section>
  );
}
