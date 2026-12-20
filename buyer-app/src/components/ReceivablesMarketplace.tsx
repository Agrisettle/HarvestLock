import { useCallback, useEffect, useState } from "react";
import { formatTokenAmount } from "../amount";
import {
  getLenderPortfolio,
  listReceivableListings,
  previewRepaymentAmount,
  submitLenderOffer,
  type LenderPortfolio,
  type MarketplaceListing,
} from "../receivables";

/**
 * Lender Receivables Marketplace & Portfolio view (#626).
 * Displays opted-in locked commitments, allows vetted lenders to submit
 * financing offers (advance amount + rate bps), and tracks assignment &
 * settlement repayment in the lender portfolio.
 */
export function ReceivablesMarketplace({
  lenderAddress,
  apiBaseUrl,
}: {
  lenderAddress: string | null;
  apiBaseUrl?: string;
}) {
  const [listings, setListings] = useState<MarketplaceListing[]>([]);
  const [portfolio, setPortfolio] = useState<LenderPortfolio | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [advanceInputs, setAdvanceInputs] = useState<Record<string, string>>({});
  const [rateInputs, setRateInputs] = useState<Record<string, string>>({});
  const [submittingId, setSubmittingId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const items = await listReceivableListings(apiBaseUrl);
      setListings(items);
      if (lenderAddress) {
        const pf = await getLenderPortfolio(lenderAddress, apiBaseUrl);
        setPortfolio(pf);
      } else {
        setPortfolio(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [apiBaseUrl, lenderAddress]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handleSubmitOffer(listing: MarketplaceListing) {
    if (!lenderAddress) return;
    const advanceAmount = (advanceInputs[listing.id] ?? listing.maxAdvanceAmount).trim();
    const rateBps = Number.parseInt(rateInputs[listing.id] ?? "400", 10);
    setSubmittingId(listing.id);
    setError(null);
    try {
      await submitLenderOffer(
        listing.id,
        { lenderAddress, advanceAmount, discountRateBps: rateBps },
        apiBaseUrl,
      );
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingId(null);
    }
  }

  return (
    <section className="card" aria-label="Receivables marketplace">
      <h2>Receivables marketplace</h2>
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      {loading && (
        <p role="status" aria-live="polite">
          Loading eligible receivables…
        </p>
      )}

      {!loading && portfolio && (
        <section aria-label="Lender portfolio">
          <h3>Lender portfolio</h3>
          <dl className="party-grid">
            <div>
              <dt>Principal deployed</dt>
              <dd data-testid="portfolio-deployed">
                {formatTokenAmount(portfolio.totalPrincipalDeployed)}
              </dd>
            </div>
            <div>
              <dt>Expected repayment</dt>
              <dd data-testid="portfolio-expected">
                {formatTokenAmount(portfolio.totalExpectedRepayment)}
              </dd>
            </div>
            <div>
              <dt>Repaid from settlement</dt>
              <dd data-testid="portfolio-repaid">
                {formatTokenAmount(portfolio.totalRepaid)}
              </dd>
            </div>
          </dl>
        </section>
      )}

      {!loading && listings.length === 0 && (
        <p role="status">No eligible commitments are currently listed.</p>
      )}

      {!loading &&
        listings.map((listing) => {
          const advanceVal = advanceInputs[listing.id] ?? listing.maxAdvanceAmount;
          const rateVal = rateInputs[listing.id] ?? "400";
          const rateBps = Number.parseInt(rateVal, 10);
          const preview = previewRepaymentAmount(advanceVal, rateBps);
          return (
            <article key={listing.id} aria-label={`Receivable ${listing.contractId}`}>
              <h3>{listing.contractId}</h3>
              <dl className="party-grid">
                <div>
                  <dt>Status</dt>
                  <dd>{listing.status}</dd>
                </div>
                <div>
                  <dt>Commitment total</dt>
                  <dd>{formatTokenAmount(listing.totalAmount)}</dd>
                </div>
                <div>
                  <dt>Max advance</dt>
                  <dd>{formatTokenAmount(listing.maxAdvanceAmount)}</dd>
                </div>
              </dl>

              {listing.status === "listed" && lenderAddress && (
                <div>
                  <label htmlFor={`adv-${listing.id}`}>
                    Advance amount (integer units) for {listing.contractId}
                  </label>
                  <input
                    id={`adv-${listing.id}`}
                    type="text"
                    value={advanceVal}
                    onChange={(e) =>
                      setAdvanceInputs((prev) => ({ ...prev, [listing.id]: e.target.value }))
                    }
                  />
                  <label htmlFor={`rate-${listing.id}`}>
                    Discount rate (bps) for {listing.contractId}
                  </label>
                  <input
                    id={`rate-${listing.id}`}
                    type="number"
                    min={0}
                    max={5000}
                    value={rateVal}
                    onChange={(e) =>
                      setRateInputs((prev) => ({ ...prev, [listing.id]: e.target.value }))
                    }
                  />
                  <p role="status">
                    Expected settlement repayment: {formatTokenAmount(preview)}
                  </p>
                  <button
                    type="button"
                    className="action-button"
                    disabled={submittingId === listing.id}
                    onClick={() => void handleSubmitOffer(listing)}
                  >
                    {submittingId === listing.id ? "Submitting offer…" : "Submit financing offer"}
                  </button>
                </div>
              )}
            </article>
          );
        })}
    </section>
  );
}
