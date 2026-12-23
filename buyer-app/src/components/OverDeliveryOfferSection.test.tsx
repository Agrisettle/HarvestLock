import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { OverDeliveryOfferSection } from "./OverDeliveryOfferSection";
import type { CommitmentDetail as CommitmentDetailType, OverDeliveryOffer } from "../api";
import * as api from "../api";
import * as wallet from "../wallet";

vi.mock("../wallet", () => ({
  signTransactionXdr: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getOverDeliveryOffer: vi.fn(),
  acceptOverDeliveryOffer: vi.fn(),
  declineOverDeliveryOffer: vi.fn(),
  submitTx: vi.fn(),
}));

const commitment: CommitmentDetailType = {
  status: "Delivered",
  buyer: "GBUYER",
  cooperative: "GCOOP",
  warehouse_operator: "GWH",
  token: "CTOKEN",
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
  delivered_quantity: 1100,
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

const pendingOffer: OverDeliveryOffer = {
  id: "offer-1",
  contract_id: "CABC",
  quantity: 100,
  unit_price: "1000",
  total_amount: "100000",
  offered_at: new Date(Date.now() - 60_000).toISOString(),
  expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  status: "pending",
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getOverDeliveryOffer).mockResolvedValue({ offer: pendingOffer });
});

describe("OverDeliveryOfferSection (#621)", () => {
  it("renders nothing for a viewer who is not the buyer", async () => {
    render(
      <OverDeliveryOfferSection commitment={commitment} contractId="CABC" walletAddress="GSOMEONE" />,
    );
    expect(screen.queryByRole("region", { name: "Over-delivery offer" })).not.toBeInTheDocument();
    expect(api.getOverDeliveryOffer).not.toHaveBeenCalled();
  });

  it("shows the offer to the buyer and accepts it: build -> sign -> submit", async () => {
    vi.mocked(api.acceptOverDeliveryOffer).mockResolvedValue({
      xdr: "UNSIGNED_TOPUP_XDR",
      offer: { ...pendingOffer, status: "accepted" },
    });
    vi.mocked(wallet.signTransactionXdr).mockResolvedValue("SIGNED_TOPUP_XDR");
    vi.mocked(api.submitTx).mockResolvedValue({ status: "SUCCESS", hash: "abc" });
    const onUpdated = vi.fn();
    const user = userEvent.setup();

    render(
      <OverDeliveryOfferSection
        commitment={commitment}
        contractId="CABC"
        walletAddress="GBUYER"
        onUpdated={onUpdated}
      />,
    );

    expect(await screen.findByText(/first refusal on/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Accept offer" }));

    await waitFor(() => expect(onUpdated).toHaveBeenCalled());
    expect(api.acceptOverDeliveryOffer).toHaveBeenCalledWith("CABC", "offer-1", "GBUYER");
    expect(wallet.signTransactionXdr).toHaveBeenCalledWith("UNSIGNED_TOPUP_XDR", "GBUYER");
    expect(api.submitTx).toHaveBeenCalledWith("SIGNED_TOPUP_XDR", "CABC");
    expect(screen.getByText(/Offer accepted/)).toBeInTheDocument();
  });

  it("disables acceptance for an expired offer and never calls the accept API", async () => {
    const expired: OverDeliveryOffer = {
      ...pendingOffer,
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    };
    vi.mocked(api.getOverDeliveryOffer).mockResolvedValue({ offer: expired });
    const user = userEvent.setup();

    render(
      <OverDeliveryOfferSection commitment={commitment} contractId="CABC" walletAddress="GBUYER" />,
    );

    expect(await screen.findByText(/offer has expired/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Accept offer" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Decline offer" })).not.toBeInTheDocument();

    // Even if a stale click handler somehow fires, no API call is made.
    await user.keyboard("{Enter}");
    expect(api.acceptOverDeliveryOffer).not.toHaveBeenCalled();
  });

  it("declines an offer and shows the refused state", async () => {
    vi.mocked(api.declineOverDeliveryOffer).mockResolvedValue({
      offer: { ...pendingOffer, status: "declined" },
    });
    const onUpdated = vi.fn();
    const user = userEvent.setup();

    render(
      <OverDeliveryOfferSection
        commitment={commitment}
        contractId="CABC"
        walletAddress="GBUYER"
        onUpdated={onUpdated}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Decline offer" }));
    await waitFor(() => expect(onUpdated).toHaveBeenCalled());
    expect(api.declineOverDeliveryOffer).toHaveBeenCalledWith("CABC", "offer-1", "GBUYER");
    expect(screen.getByText(/Offer declined/)).toBeInTheDocument();
  });

  it("surfaces an accept failure in an alert banner instead of crashing", async () => {
    vi.mocked(api.acceptOverDeliveryOffer).mockRejectedValue(new Error("This over-delivery offer has expired"));
    const user = userEvent.setup();

    render(
      <OverDeliveryOfferSection commitment={commitment} contractId="CABC" walletAddress="GBUYER" />,
    );

    await user.click(await screen.findByRole("button", { name: "Accept offer" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This over-delivery offer has expired");
  });
});
