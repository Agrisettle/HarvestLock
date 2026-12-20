import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { OverDeliveryOfferSection } from "./OverDeliveryOfferSection";
import type { CommitmentDetail } from "../api";
import type { OverDeliveryOffer } from "../overDelivery";
import { expectNoA11yViolations } from "../a11y";

const apiMocks = vi.hoisted(() => ({
  getOverDeliveryOffer: vi.fn(),
  buildAcceptOverDeliveryTx: vi.fn(),
  declineOverDeliveryOffer: vi.fn(),
  submitTx: vi.fn(),
}));

const walletMocks = vi.hoisted(() => ({
  signTransactionXdr: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getOverDeliveryOffer: apiMocks.getOverDeliveryOffer,
  buildAcceptOverDeliveryTx: apiMocks.buildAcceptOverDeliveryTx,
  declineOverDeliveryOffer: apiMocks.declineOverDeliveryOffer,
  submitTx: apiMocks.submitTx,
}));

vi.mock("../wallet", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../wallet")>()),
  signTransactionXdr: walletMocks.signTransactionXdr,
}));

const BUYER = "GBUYERADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const OTHER = "GOTHERADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";

const surplusCommitment: CommitmentDetail = {
  status: "Locked",
  buyer: BUYER,
  cooperative: "GCOOPADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  warehouse_operator: "GWHADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  token: "CTOKENADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  total_amount: "1000000000",
  advance1_bps: 1500,
  advance2_bps: 2000,
  claim_window_secs: "3600",
  remainder_window_secs: "604800",
  created_at: "1788245397",
  delivery_deadline: "1798245397",
  advance1_deadline: "0",
  advance1_claimed: false,
  advance1_expired: false,
  advance2_deadline: "0",
  advance2_claimed: false,
  advance2_expired: false,
  remainder_deadline: "0",
  remainder_funded: false,
  contracted_quantity: 1000,
  grade_price_bps: [10_000],
  delivered_quantity: 1200,
  grade_index: 0,
  settlement_bps: 0,
  fx_resolved: false,
  fx_adjusted_total: "0",
  fx_shortfall_amount: "0",
  fx_shortfall_funded: false,
  fx_shortfall_deadline: "0",
  dispute_pre_status: "Draft",
  dispute_deadline: "0",
};

const activeOffer: OverDeliveryOffer = {
  id: "offer-42",
  contractId: "CCONTRACT1",
  contractedQuantity: 1000,
  deliveredQuantity: 1200,
  surplusQuantity: 200,
  agreedUnitPrice: "1000000",
  topUpAmount: "200000000",
  status: "open",
  offeredAt: "2026-12-20T00:00:00.000Z",
  expiresAt: "2026-12-21T00:00:00.000Z",
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("OverDeliveryOfferSection (#621)", () => {
  it("accepts an active over-delivery offer by building, signing, and submitting the on-chain top-up", async () => {
    const user = userEvent.setup();
    const onResolved = vi.fn();
    const now = Date.parse("2026-12-20T12:00:00.000Z");

    apiMocks.buildAcceptOverDeliveryTx.mockResolvedValue({ xdr: "UNSIGNED_TOPUP_XDR" });
    walletMocks.signTransactionXdr.mockResolvedValue("SIGNED_TOPUP_XDR");
    apiMocks.submitTx.mockResolvedValue({ hash: "TXHASH123", status: "SUCCESS" });

    const { container } = render(
      <OverDeliveryOfferSection
        commitment={surplusCommitment}
        contractId="CCONTRACT1"
        walletAddress={BUYER}
        initialOffer={activeOffer}
        nowMs={() => now}
        onResolved={onResolved}
      />,
    );

    expect(screen.getByText(/Over-delivery offer — first refusal/i)).toBeInTheDocument();
    expect(screen.getByTestId("over-delivery-topup")).toHaveTextContent("20");
    await expectNoA11yViolations(container);

    const acceptBtn = screen.getByRole("button", { name: /Accept & top up/i });
    expect(acceptBtn).toBeEnabled();

    await user.click(acceptBtn);

    await waitFor(() => {
      expect(apiMocks.buildAcceptOverDeliveryTx).toHaveBeenCalledWith(
        "CCONTRACT1",
        "offer-42",
        BUYER,
        "200000000",
      );
    });
    expect(walletMocks.signTransactionXdr).toHaveBeenCalledWith("UNSIGNED_TOPUP_XDR", BUYER);
    expect(apiMocks.submitTx).toHaveBeenCalledWith("SIGNED_TOPUP_XDR", "CCONTRACT1");
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Over-delivery offer accepted/i)).toBeInTheDocument();
  });

  it("cannot accept an expired over-delivery offer (disabled button & zero on-chain calls)", async () => {
    const afterExpiry = Date.parse("2026-12-21T00:05:00.000Z");

    const { container } = render(
      <OverDeliveryOfferSection
        commitment={surplusCommitment}
        contractId="CCONTRACT1"
        walletAddress={BUYER}
        initialOffer={activeOffer}
        nowMs={() => afterExpiry}
      />,
    );

    expect(screen.getByText(/Over-delivery offer expired/i)).toBeInTheDocument();
    expect(
      screen.getByText(/This over-delivery offer has expired and can no longer be accepted/i),
    ).toBeInTheDocument();

    const acceptBtn = screen.getByRole("button", { name: /Accept & top up/i });
    const declineBtn = screen.getByRole("button", { name: /Decline offer/i });
    expect(acceptBtn).toBeDisabled();
    expect(declineBtn).toBeDisabled();

    expect(apiMocks.buildAcceptOverDeliveryTx).not.toHaveBeenCalled();
    expect(walletMocks.signTransactionXdr).not.toHaveBeenCalled();
    expect(apiMocks.submitTx).not.toHaveBeenCalled();
    await expectNoA11yViolations(container);
  });

  it("blocks acceptance at click time if the offer expires right before the buyer clicks Accept", async () => {
    const user = userEvent.setup();
    let currentTime = Date.parse("2026-12-20T23:59:59.000Z");

    render(
      <OverDeliveryOfferSection
        commitment={surplusCommitment}
        contractId="CCONTRACT1"
        walletAddress={BUYER}
        initialOffer={activeOffer}
        nowMs={() => currentTime}
      />,
    );

    const acceptBtn = screen.getByRole("button", { name: /Accept & top up/i });
    expect(acceptBtn).toBeEnabled();

    // Clock advances past the expiry boundary before the buyer clicks Accept
    currentTime = Date.parse("2026-12-21T00:00:05.000Z");
    await user.click(acceptBtn);

    expect(apiMocks.buildAcceptOverDeliveryTx).not.toHaveBeenCalled();
    expect(walletMocks.signTransactionXdr).not.toHaveBeenCalled();
    expect(apiMocks.submitTx).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/expired/i);
    expect(acceptBtn).toBeDisabled();
  });

  it("lets the buyer decline an active over-delivery offer with an optional reason", async () => {
    const user = userEvent.setup();
    const onResolved = vi.fn();
    const now = Date.parse("2026-12-20T12:00:00.000Z");

    apiMocks.declineOverDeliveryOffer.mockResolvedValue({
      offer: { ...activeOffer, status: "declined", decidedAt: "2026-12-20T12:00:01.000Z" },
    });

    render(
      <OverDeliveryOfferSection
        commitment={surplusCommitment}
        contractId="CCONTRACT1"
        walletAddress={BUYER}
        initialOffer={activeOffer}
        nowMs={() => now}
        onResolved={onResolved}
      />,
    );

    await user.click(screen.getByRole("button", { name: /Decline offer/i }));
    await user.type(screen.getByLabelText(/Reason for declining/i), "Warehouse full");
    await user.click(screen.getByRole("button", { name: /Confirm decline/i }));

    await waitFor(() => {
      expect(apiMocks.declineOverDeliveryOffer).toHaveBeenCalledWith(
        "CCONTRACT1",
        "offer-42",
        BUYER,
        "Warehouse full",
      );
    });
    expect(onResolved).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Over-delivery offer declined")).toBeInTheDocument();
  });

  it("disables accept/decline for non-buyer wallets and fetches automatically when delivered > contracted", async () => {
    const now = Date.parse("2026-12-20T12:00:00.000Z");
    apiMocks.getOverDeliveryOffer.mockResolvedValue({ offer: activeOffer });

    render(
      <OverDeliveryOfferSection
        commitment={surplusCommitment}
        contractId="CCONTRACT1"
        walletAddress={OTHER}
        nowMs={() => now}
      />,
    );

    await waitFor(() => {
      expect(apiMocks.getOverDeliveryOffer).toHaveBeenCalledWith("CCONTRACT1");
    });
    expect(
      screen.getByText(/Only the commitment buyer can accept or decline/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Accept & top up/i })).toBeDisabled();
  });
});
