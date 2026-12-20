import { randomUUID } from "node:crypto";

export type ReceivableListingStatus = "listed" | "assigned" | "repaid" | "withdrawn";
export type ReceivableOfferStatus = "open" | "accepted" | "rejected" | "withdrawn" | "repaid";

export interface ReceivableListing {
  id: string;
  contractId: string;
  cooperativeAddress: string;
  buyerAddress: string;
  totalAmount: string;
  maxAdvanceAmount: string;
  status: ReceivableListingStatus;
  assignedOfferId: string | null;
  assignmentTxHash: string | null;
  repaidAmount: string;
  repaymentTxHash: string | null;
  optedInAt: string;
  assignedAt: string | null;
  repaidAt: string | null;
}

export interface ReceivableOffer {
  id: string;
  listingId: string;
  contractId: string;
  lenderAddress: string;
  advanceAmount: string;
  /** Discount/financing fee in basis points (0..5000 = 0%..50%). */
  discountRateBps: number;
  /** Total repayment due to lender at settlement: advance + floor(advance * discountRateBps / 10_000). */
  repaymentAmount: string;
  status: ReceivableOfferStatus;
  createdAt: string;
  acceptedAt: string | null;
  repaidAt: string | null;
}

export interface ReceivableListingWithOffers extends ReceivableListing {
  offers: ReceivableOffer[];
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
  status: ReceivableOfferStatus;
  assignmentTxHash: string | null;
  repaymentTxHash: string | null;
  createdAt: string;
  acceptedAt: string | null;
  repaidAt: string | null;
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

export interface SettlementRepaymentEvent {
  contractId: string;
  settledAmount: string;
  txHash: string;
  settledAt?: string;
}

export interface AssignmentXdrPayload {
  contractId: string;
  listingId: string;
  offerId: string;
  cooperativeAddress: string;
  lenderAddress: string;
  advanceAmount: string;
  repaymentAmount: string;
}

export type AssignmentXdrBuilder = (
  payload: AssignmentXdrPayload,
) => Promise<{ xdr: string }> | { xdr: string };

export interface ReceivablesQueryable {
  query<T = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

const STELLAR_PUBKEY_RE = /^G[A-Z2-7]{55}$/;
const MAX_DISCOUNT_RATE_BPS = 5000;

export function assertStellarAddress(address: string, field: string): void {
  if (!STELLAR_PUBKEY_RE.test(address)) {
    throw new Error(`${field} must be a valid Stellar public key (G...)`);
  }
}

export function assertPositiveAmount(amount: string, field: string): bigint {
  let value: bigint;
  try {
    value = BigInt(amount);
  } catch {
    throw new Error(`${field} must be an integer token amount string`);
  }
  if (value <= 0n) {
    throw new Error(`${field} must be greater than zero`);
  }
  return value;
}

/**
 * Exact BigInt repayment calculation matching Soroban floor basis-point math:
 *   repaymentAmount = advanceAmount + floor(advanceAmount * discountRateBps / 10_000)
 */
export function computeReceivableRepayment(
  advanceAmount: string,
  discountRateBps: number,
): string {
  const principal = assertPositiveAmount(advanceAmount, "advanceAmount");
  if (
    !Number.isInteger(discountRateBps) ||
    discountRateBps < 0 ||
    discountRateBps > MAX_DISCOUNT_RATE_BPS
  ) {
    throw new RangeError(
      `discountRateBps must be an integer between 0 and ${MAX_DISCOUNT_RATE_BPS}`,
    );
  }
  const fee = (principal * BigInt(discountRateBps)) / 10_000n;
  return (principal + fee).toString();
}

export function defaultBuildAssignmentXdr(payload: AssignmentXdrPayload): { xdr: string } {
  const encoded = Buffer.from(
    JSON.stringify({
      op: "assign_receivable",
      contractId: payload.contractId,
      cooperative: payload.cooperativeAddress,
      lender: payload.lenderAddress,
      advanceAmount: payload.advanceAmount,
      repaymentAmount: payload.repaymentAmount,
    }),
    "utf8",
  ).toString("base64");
  return { xdr: encoded };
}

export interface ReceivablesStore {
  createListing(input: {
    contractId: string;
    commitmentStatus: string;
    cooperativeAddress: string;
    buyerAddress: string;
    totalAmount: string;
    maxAdvanceAmount: string;
  }): Promise<ReceivableListing>;
  listListings(status?: ReceivableListingStatus): Promise<ReceivableListingWithOffers[]>;
  getListing(listingId: string): Promise<ReceivableListingWithOffers | null>;
  getListingByContractId(contractId: string): Promise<ReceivableListingWithOffers | null>;
  submitOffer(input: {
    listingId: string;
    lenderAddress: string;
    advanceAmount: string;
    discountRateBps: number;
  }): Promise<ReceivableOffer>;
  acceptOffer(input: {
    listingId: string;
    offerId: string;
    cooperativeAddress: string;
    assignmentTxHash?: string;
    buildAssignmentXdr?: AssignmentXdrBuilder;
  }): Promise<{
    listing: ReceivableListing;
    offer: ReceivableOffer;
    assignmentXdr: string;
  }>;
  recordSettlementRepayment(event: SettlementRepaymentEvent): Promise<{
    applied: boolean;
    idempotent: boolean;
    listing: ReceivableListing | null;
    repaidAmount: string;
  }>;
  getLenderPortfolio(lenderAddress: string): Promise<LenderPortfolio>;
}

export class InMemoryReceivablesStore implements ReceivablesStore {
  private readonly listings = new Map<string, ReceivableListing>();
  private readonly listingByContract = new Map<string, string>();
  private readonly offers = new Map<string, ReceivableOffer>();

  reset(): void {
    this.listings.clear();
    this.listingByContract.clear();
    this.offers.clear();
  }

  async createListing(input: {
    contractId: string;
    commitmentStatus: string;
    cooperativeAddress: string;
    buyerAddress: string;
    totalAmount: string;
    maxAdvanceAmount: string;
  }): Promise<ReceivableListing> {
    if (input.commitmentStatus !== "Locked") {
      throw new Error(
        `Only Locked commitments are eligible for receivables financing (got ${input.commitmentStatus})`,
      );
    }
    assertStellarAddress(input.cooperativeAddress, "cooperativeAddress");
    assertStellarAddress(input.buyerAddress, "buyerAddress");
    const total = assertPositiveAmount(input.totalAmount, "totalAmount");
    const maxAdvance = assertPositiveAmount(input.maxAdvanceAmount, "maxAdvanceAmount");
    if (maxAdvance > total) {
      throw new Error("maxAdvanceAmount cannot exceed commitment totalAmount");
    }
    if (this.listingByContract.has(input.contractId)) {
      throw new Error(`Commitment ${input.contractId} is already listed`);
    }

    const listing: ReceivableListing = {
      id: randomUUID(),
      contractId: input.contractId,
      cooperativeAddress: input.cooperativeAddress,
      buyerAddress: input.buyerAddress,
      totalAmount: total.toString(),
      maxAdvanceAmount: maxAdvance.toString(),
      status: "listed",
      assignedOfferId: null,
      assignmentTxHash: null,
      repaidAmount: "0",
      repaymentTxHash: null,
      optedInAt: new Date().toISOString(),
      assignedAt: null,
      repaidAt: null,
    };
    this.listings.set(listing.id, listing);
    this.listingByContract.set(listing.contractId, listing.id);
    return { ...listing };
  }

  private offersForListing(listingId: string): ReceivableOffer[] {
    return Array.from(this.offers.values())
      .filter((o) => o.listingId === listingId)
      .sort((a, b) => a.discountRateBps - b.discountRateBps)
      .map((o) => ({ ...o }));
  }

  async listListings(status?: ReceivableListingStatus): Promise<ReceivableListingWithOffers[]> {
    const all = Array.from(this.listings.values());
    const filtered = status ? all.filter((l) => l.status === status) : all;
    return filtered.map((l) => ({
      ...l,
      offers: this.offersForListing(l.id),
    }));
  }

  async getListing(listingId: string): Promise<ReceivableListingWithOffers | null> {
    const listing = this.listings.get(listingId);
    if (!listing) return null;
    return { ...listing, offers: this.offersForListing(listing.id) };
  }

  async getListingByContractId(contractId: string): Promise<ReceivableListingWithOffers | null> {
    const id = this.listingByContract.get(contractId);
    return id ? this.getListing(id) : null;
  }

  async submitOffer(input: {
    listingId: string;
    lenderAddress: string;
    advanceAmount: string;
    discountRateBps: number;
  }): Promise<ReceivableOffer> {
    const listing = this.listings.get(input.listingId);
    if (!listing) {
      throw new Error(`Receivable listing ${input.listingId} not found`);
    }
    if (listing.status !== "listed") {
      throw new Error(`Receivable listing is not open for offers (status: ${listing.status})`);
    }
    assertStellarAddress(input.lenderAddress, "lenderAddress");
    const advance = assertPositiveAmount(input.advanceAmount, "advanceAmount");
    if (advance > BigInt(listing.maxAdvanceAmount)) {
      throw new Error("Offer advanceAmount exceeds listing maxAdvanceAmount");
    }
    const repaymentAmount = computeReceivableRepayment(
      advance.toString(),
      input.discountRateBps,
    );
    if (BigInt(repaymentAmount) > BigInt(listing.totalAmount)) {
      throw new Error("Calculated repaymentAmount exceeds commitment totalAmount");
    }

    const offer: ReceivableOffer = {
      id: randomUUID(),
      listingId: listing.id,
      contractId: listing.contractId,
      lenderAddress: input.lenderAddress,
      advanceAmount: advance.toString(),
      discountRateBps: input.discountRateBps,
      repaymentAmount,
      status: "open",
      createdAt: new Date().toISOString(),
      acceptedAt: null,
      repaidAt: null,
    };
    this.offers.set(offer.id, offer);
    return { ...offer };
  }

  async acceptOffer(input: {
    listingId: string;
    offerId: string;
    cooperativeAddress: string;
    assignmentTxHash?: string;
    buildAssignmentXdr?: AssignmentXdrBuilder;
  }): Promise<{
    listing: ReceivableListing;
    offer: ReceivableOffer;
    assignmentXdr: string;
  }> {
    const listing = this.listings.get(input.listingId);
    if (!listing) throw new Error(`Receivable listing ${input.listingId} not found`);
    if (listing.cooperativeAddress !== input.cooperativeAddress) {
      throw new Error("Only the listing cooperative can accept a lender offer");
    }
    if (listing.status !== "listed") {
      throw new Error(`Listing cannot accept offers in status ${listing.status}`);
    }
    const offer = this.offers.get(input.offerId);
    if (!offer || offer.listingId !== listing.id) {
      throw new Error(`Offer ${input.offerId} not found for listing ${listing.id}`);
    }
    if (offer.status !== "open") {
      throw new Error(`Offer ${input.offerId} is no longer open (${offer.status})`);
    }

    const builder = input.buildAssignmentXdr ?? defaultBuildAssignmentXdr;
    const { xdr } = await builder({
      contractId: listing.contractId,
      listingId: listing.id,
      offerId: offer.id,
      cooperativeAddress: listing.cooperativeAddress,
      lenderAddress: offer.lenderAddress,
      advanceAmount: offer.advanceAmount,
      repaymentAmount: offer.repaymentAmount,
    });

    const now = new Date().toISOString();
    for (const candidate of this.offers.values()) {
      if (candidate.listingId === listing.id && candidate.id !== offer.id && candidate.status === "open") {
        candidate.status = "rejected";
      }
    }
    offer.status = "accepted";
    offer.acceptedAt = now;

    listing.status = "assigned";
    listing.assignedOfferId = offer.id;
    listing.assignedAt = now;
    listing.assignmentTxHash = input.assignmentTxHash ?? null;

    return {
      listing: { ...listing },
      offer: { ...offer },
      assignmentXdr: xdr,
    };
  }

  async recordSettlementRepayment(event: SettlementRepaymentEvent): Promise<{
    applied: boolean;
    idempotent: boolean;
    listing: ReceivableListing | null;
    repaidAmount: string;
  }> {
    const listingId = this.listingByContract.get(event.contractId);
    if (!listingId) {
      return { applied: false, idempotent: false, listing: null, repaidAmount: "0" };
    }
    const listing = this.listings.get(listingId)!;
    if (listing.status === "repaid") {
      return {
        applied: false,
        idempotent: true,
        listing: { ...listing },
        repaidAmount: listing.repaidAmount,
      };
    }
    if (listing.status !== "assigned" || !listing.assignedOfferId) {
      return {
        applied: false,
        idempotent: false,
        listing: { ...listing },
        repaidAmount: "0",
      };
    }

    const offer = this.offers.get(listing.assignedOfferId)!;
    const settled = assertPositiveAmount(event.settledAmount, "settledAmount");
    const due = BigInt(offer.repaymentAmount);
    const paid = settled >= due ? due : settled;
    const repaidAt = event.settledAt ?? new Date().toISOString();

    listing.status = "repaid";
    listing.repaidAmount = paid.toString();
    listing.repaymentTxHash = event.txHash;
    listing.repaidAt = repaidAt;

    offer.status = "repaid";
    offer.repaidAt = repaidAt;

    return {
      applied: true,
      idempotent: false,
      listing: { ...listing },
      repaidAmount: paid.toString(),
    };
  }

  async getLenderPortfolio(lenderAddress: string): Promise<LenderPortfolio> {
    assertStellarAddress(lenderAddress, "lenderAddress");
    const lenderOffers = Array.from(this.offers.values()).filter(
      (o) => o.lenderAddress === lenderAddress,
    );

    let deployed = 0n;
    let expected = 0n;
    let repaid = 0n;
    let openOffersCount = 0;
    let assignedCount = 0;
    let repaidCount = 0;

    const positions: LenderPortfolioPosition[] = lenderOffers.map((o) => {
      const listing = this.listings.get(o.listingId)!;
      if (o.status === "open") openOffersCount += 1;
      if (o.status === "accepted") {
        assignedCount += 1;
        deployed += BigInt(o.advanceAmount);
        expected += BigInt(o.repaymentAmount);
      }
      if (o.status === "repaid") {
        repaidCount += 1;
        deployed += BigInt(o.advanceAmount);
        expected += BigInt(o.repaymentAmount);
        repaid += BigInt(listing.repaidAmount);
      }
      return {
        offerId: o.id,
        listingId: o.listingId,
        contractId: o.contractId,
        cooperativeAddress: listing.cooperativeAddress,
        buyerAddress: listing.buyerAddress,
        advanceAmount: o.advanceAmount,
        discountRateBps: o.discountRateBps,
        repaymentAmount: o.repaymentAmount,
        repaidAmount: o.status === "repaid" ? listing.repaidAmount : "0",
        status: o.status,
        assignmentTxHash: listing.assignedOfferId === o.id ? listing.assignmentTxHash : null,
        repaymentTxHash: o.status === "repaid" ? listing.repaymentTxHash : null,
        createdAt: o.createdAt,
        acceptedAt: o.acceptedAt,
        repaidAt: o.repaidAt,
      };
    });

    return {
      lenderAddress,
      totalPrincipalDeployed: deployed.toString(),
      totalExpectedRepayment: expected.toString(),
      totalRepaid: repaid.toString(),
      openOffersCount,
      assignedCount,
      repaidCount,
      positions,
    };
  }
}
