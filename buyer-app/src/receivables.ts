/**
 * Frontend client & exact math helpers for the Receivables Marketplace (#626).
 */

export interface MarketplaceOffer {
  id: string;
  listingId: string;
  contractId: string;
  lenderAddress: string;
  advanceAmount: string;
  discountRateBps: number;
  repaymentAmount: string;
  status: "open" | "accepted" | "rejected" | "withdrawn" | "repaid";
  createdAt: string;
}

export interface MarketplaceListing {
  id: string;
  contractId: string;
  cooperativeAddress: string;
  buyerAddress: string;
  totalAmount: string;
  maxAdvanceAmount: string;
  status: "listed" | "assigned" | "repaid" | "withdrawn";
  assignedOfferId: string | null;
  assignmentTxHash: string | null;
  repaidAmount: string;
  repaymentTxHash: string | null;
  offers: MarketplaceOffer[];
}

export interface LenderPortfolioPosition {
  offerId: string;
  listingId: string;
  contractId: string;
  cooperativeAddress: string;
  buyerAddress: string;
  advanceAmount: string;
  discountRateBps: number;
  repaymentAmount: string;
  repaidAmount: string;
  status: MarketplaceOffer["status"];
  assignmentTxHash: string | null;
  repaymentTxHash: string | null;
}

export interface LenderPortfolio {
  lenderAddress: string;
  totalPrincipalDeployed: string;
  totalExpectedRepayment: string;
  totalRepaid: string;
  openOffersCount: number;
  assignedCount: number;
  repaidCount: number;
  positions: LenderPortfolioPosition[];
}

const DEFAULT_API_URL: string =
  (import.meta.env.VITE_API_URL as string | undefined) ?? "http://localhost:3000";

export function previewRepaymentAmount(advanceAmount: string, discountRateBps: number): string {
  try {
    const principal = BigInt(advanceAmount);
    if (principal <= 0n || !Number.isInteger(discountRateBps) || discountRateBps < 0) return "0";
    return (principal + (principal * BigInt(discountRateBps)) / 10_000n).toString();
  } catch {
    return "0";
  }
}

export async function listReceivableListings(
  apiBaseUrl = DEFAULT_API_URL,
): Promise<MarketplaceListing[]> {
  const res = await fetch(`${apiBaseUrl}/receivables/listings`);
  if (!res.ok) throw new Error(`Failed to load receivables (${res.status})`);
  const data = (await res.json()) as { items: MarketplaceListing[] };
  return data.items;
}

export async function submitLenderOffer(
  listingId: string,
  payload: { lenderAddress: string; advanceAmount: string; discountRateBps: number },
  apiBaseUrl = DEFAULT_API_URL,
): Promise<MarketplaceOffer> {
  const res = await fetch(
    `${apiBaseUrl}/receivables/listings/${encodeURIComponent(listingId)}/offers`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Offer rejected: ${text}`);
  }
  const data = (await res.json()) as { offer: MarketplaceOffer };
  return data.offer;
}

export async function getLenderPortfolio(
  lenderAddress: string,
  apiBaseUrl = DEFAULT_API_URL,
): Promise<LenderPortfolio> {
  const res = await fetch(
    `${apiBaseUrl}/receivables/lenders/${encodeURIComponent(lenderAddress)}/portfolio`,
  );
  if (!res.ok) throw new Error(`Failed to load lender portfolio (${res.status})`);
  return (await res.json()) as LenderPortfolio;
}
