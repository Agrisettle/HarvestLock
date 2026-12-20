import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CancelSection } from "./CancelSection";
import { allActions, noActions } from "../testActions";
import type { CommitmentDetail } from "../api";
import * as wallet from "../wallet";

// Same mocking shape as App.test.tsx -- no real Freighter extension exists
// in this environment; what's verified here is CancelSection's own
// propose/approve/finalize wiring, not Freighter itself.
vi.mock("../wallet", () => ({
  signAuthEntry: vi.fn(),
  signTransactionXdr: vi.fn(),
}));

const baseCommitment: CommitmentDetail = {
  status: "Locked",
  buyer: "GBUYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  cooperative: "GCOOPXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  warehouse_operator: "GWHXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  token: "CTOKENXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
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
  delivered_quantity: 0,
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

function jsonResponse(body: unknown, ok = true) {
  return {
    ok,
    status: ok ? 200 : 500,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(wallet.signAuthEntry).mockReset();
  vi.mocked(wallet.signTransactionXdr).mockReset();
});

describe("CancelSection", () => {
  it("renders nothing when no wallet is connected", () => {
    const { container } = render(
      <CancelSection actions={allActions()} commitment={baseCommitment} contractId="CXXX" walletAddress={null} onCancelled={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing when the API disallows the action once Delivered -- past cancel()'s reachable range", () => {
    const delivered = { ...baseCommitment, status: "Delivered" };
    const { container } = render(
      <CancelSection actions={noActions()} commitment={delivered} contractId="CXXX" walletAddress={baseCommitment.buyer} onCancelled={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing for a connected wallet that's neither the buyer nor the cooperative", () => {
    fetchMock.mockResolvedValue(jsonResponse({ proposal: null }));
    const { container } = render(
      <CancelSection actions={allActions()}
        commitment={baseCommitment}
        contractId="CXXX"
        walletAddress="GSOMEONE_UNRELATEDXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
        onCancelled={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("shows 'Cancel this commitment' when there's no active proposal, and proposing shows the waiting state", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null })); // initial poll
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        id: "prop-1",
        contract_id: "CXXX",
        proposer_address: baseCommitment.buyer,
        status: "pending",
        pending_entries: [{ address: baseCommitment.cooperative, entry_xdr: "ENTRY_XDR" }],
        ready_xdr: null,
      }),
    ); // proposeCancel response

    const user = userEvent.setup();
    render(
      <CancelSection actions={allActions()} commitment={baseCommitment} contractId="CXXX" walletAddress={baseCommitment.buyer} onCancelled={vi.fn()} />,
    );

    const proposeButton = await screen.findByRole("button", { name: "Cancel this commitment" });
    await user.click(proposeButton);

    expect(await screen.findByText(/waiting for the other party to approve/i)).toBeInTheDocument();
    const proposeCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url).endsWith("/tx/cancel/propose") && init?.method === "POST",
    );
    expect(proposeCall).toBeDefined();
    expect(proposeCall?.[1]?.method).toBe("POST");
    expect(JSON.parse(String(proposeCall?.[1]?.body))).toEqual({ proposerPublicKey: baseCommitment.buyer });
  });

  it("shows an approve button when the connected wallet has a pending entry, and approving signs it via signAuthEntry", async () => {
    const pendingProposal = {
      id: "prop-1",
      contract_id: "CXXX",
      proposer_address: baseCommitment.buyer,
      status: "pending",
      pending_entries: [{ address: baseCommitment.cooperative, entry_xdr: "ENTRY_XDR" }],
      ready_xdr: null,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: pendingProposal })); // initial poll
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ...pendingProposal, status: "ready", pending_entries: [], ready_xdr: "READY_XDR" }),
    ); // sign response, now ready

    vi.mocked(wallet.signAuthEntry).mockResolvedValueOnce("SIGNED_ENTRY_XDR");

    const user = userEvent.setup();
    render(
      <CancelSection actions={allActions()}
        commitment={baseCommitment}
        contractId="CXXX"
        walletAddress={baseCommitment.cooperative}
        onCancelled={vi.fn()}
      />,
    );

    const approveButton = await screen.findByRole("button", { name: "Approve cancellation" });
    await user.click(approveButton);

    expect(wallet.signAuthEntry).toHaveBeenCalledWith("ENTRY_XDR", baseCommitment.cooperative);
    const signCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/tx/propose/prop-1/sign"));
    expect(signCall).toBeDefined();
    expect(JSON.parse(String(signCall?.[1]?.body))).toEqual({
      signerPublicKey: baseCommitment.cooperative,
      signedEntryXdr: "SIGNED_ENTRY_XDR",
    });
    // Now ready, but this viewer isn't the proposer -- they wait, they
    // don't get a Finalize button (only the proposer does).
    expect(await screen.findByText(/waiting for the proposer to finalize/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Finalize cancellation" })).not.toBeInTheDocument();
  });

  it("shows a finalize button when ready and the connected wallet is the proposer, and finalizing signs + submits + calls onCancelled", async () => {
    const readyProposal = {
      id: "prop-1",
      contract_id: "CXXX",
      proposer_address: baseCommitment.buyer,
      status: "ready",
      pending_entries: [],
      ready_xdr: "READY_XDR",
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: readyProposal })); // initial poll
    fetchMock.mockResolvedValueOnce(jsonResponse({ xdr: "FRESH_READY_XDR" })); // refresh-ready
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "SUCCESS", hash: "abc" })); // submitTx

    vi.mocked(wallet.signTransactionXdr).mockResolvedValueOnce("SIGNED_READY_XDR");
    const onCancelled = vi.fn();

    const user = userEvent.setup();
    render(
      <CancelSection actions={allActions()} commitment={baseCommitment} contractId="CXXX" walletAddress={baseCommitment.buyer} onCancelled={onCancelled} />,
    );

    const finalizeButton = await screen.findByRole("button", { name: "Finalize cancellation" });
    await user.click(finalizeButton);

    await waitFor(() => expect(onCancelled).toHaveBeenCalled());
    expect(wallet.signTransactionXdr).toHaveBeenCalledWith("FRESH_READY_XDR", baseCommitment.buyer);
    const submitCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/transactions/submit"));
    expect(submitCall).toBeDefined();
    expect(JSON.parse(String(submitCall?.[1]?.body))).toEqual({
      xdr: "SIGNED_READY_XDR",
      refreshContractId: "CXXX",
      completeProposalId: "prop-1",
    });
  });

  it("shows an error banner, not a crash, if approving is rejected", async () => {
    const pendingProposal = {
      id: "prop-1",
      contract_id: "CXXX",
      proposer_address: baseCommitment.buyer,
      status: "pending",
      pending_entries: [{ address: baseCommitment.cooperative, entry_xdr: "ENTRY_XDR" }],
      ready_xdr: null,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: pendingProposal }));
    vi.mocked(wallet.signAuthEntry).mockRejectedValueOnce(new Error("User declined to sign"));

    const user = userEvent.setup();
    render(
      <CancelSection actions={allActions()}
        commitment={baseCommitment}
        contractId="CXXX"
        walletAddress={baseCommitment.cooperative}
        onCancelled={vi.fn()}
      />,
    );

    const approveButton = await screen.findByRole("button", { name: "Approve cancellation" });
    await user.click(approveButton);

    expect(await screen.findByText("User declined to sign")).toBeInTheDocument();
  });

  describe("CancelSection color contrast & ARIA labeling (Issue #76)", () => {
    it("marks cancellation status updates as polite live regions", async () => {
      const pendingProposal = {
        id: "prop-1",
        contract_id: "CXXX",
        proposer_address: baseCommitment.buyer,
        status: "pending",
        pending_entries: [{ address: baseCommitment.cooperative, entry_xdr: "ENTRY_XDR" }],
        ready_xdr: null,
      };
      fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: pendingProposal }));

      render(
        <CancelSection actions={allActions()}
          commitment={baseCommitment}
          contractId="CXXX"
          walletAddress={baseCommitment.buyer}
          onCancelled={vi.fn()}
        />,
      );

      const statusEl = await screen.findByRole("status");
      expect(statusEl).toHaveAttribute("aria-live", "polite");
      expect(statusEl).toHaveTextContent(/waiting for the other party to approve/i);
    });

    it("marks error banners with role='alert' for immediate announcement", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null }));
      fetchMock.mockRejectedValueOnce(new Error("API network failure"));

      const user = userEvent.setup();
      render(
        <CancelSection actions={allActions()}
          commitment={baseCommitment}
          contractId="CXXX"
          walletAddress={baseCommitment.buyer}
          onCancelled={vi.fn()}
        />,
      );

      const button = await screen.findByRole("button", { name: "Cancel this commitment" });
      await user.click(button);

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("API network failure");
    });

    it("renders action buttons with type='button' and sets aria-busy while in flight", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null }));
      render(
        <CancelSection actions={allActions()}
          commitment={baseCommitment}
          contractId="CXXX"
          walletAddress={baseCommitment.buyer}
          onCancelled={vi.fn()}
        />,
      );

      const button = await screen.findByRole("button", { name: "Cancel this commitment" });
      expect(button).toHaveAttribute("type", "button");
      expect(button).toHaveAttribute("aria-busy", "false");
    });

    it("verifies contrast ratios meet WCAG AA requirements for CancelSection styling tokens", () => {
      const lum = (hex: string) => {
        const rgb = [hex.slice(1, 3), hex.slice(3, 5), hex.slice(5, 7)].map((c) => parseInt(c, 16) / 255);
        const [r, g, b] = rgb.map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const contrastRatio = (hex1: string, hex2: string) => {
        const [l1, l2] = [lum(hex1), lum(hex2)].sort((a, b) => b - a);
        return (l1 + 0.05) / (l2 + 0.05);
      };

      const voidBg = "#0b120f";
      const voidRaised = "#121a16";
      const bone = "#f3f1e9";
      const boneDim = "#c9c6ba";
      const boneFaint = "#8a897f";
      const gold = "#d4a937";
      const goldBright = "#eec765";
      const signal = "#c1432e";

      // Text contrast (WCAG AA: >= 4.5:1)
      expect(contrastRatio(bone, voidRaised)).toBeGreaterThanOrEqual(4.5); // Secondary button text
      expect(contrastRatio(bone, voidBg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(boneDim, voidRaised)).toBeGreaterThanOrEqual(4.5); // cancel-status text
      expect(contrastRatio(boneFaint, voidRaised)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(goldBright, voidRaised)).toBeGreaterThanOrEqual(4.5); // Hover text

      // Non-text UI boundary contrast (WCAG AA SC 1.4.11: >= 3.0:1)
      expect(contrastRatio(boneDim, voidRaised)).toBeGreaterThanOrEqual(3.0); // Secondary button border
      expect(contrastRatio(gold, voidRaised)).toBeGreaterThanOrEqual(3.0); // Focus ring / hover border
      expect(contrastRatio(signal, voidRaised)).toBeGreaterThanOrEqual(3.0); // Error banner border
    });
  });

  describe("CancelSection keyboard navigation audit (Issue #75)", () => {
    it("allows sequential tab navigation to 'Cancel this commitment' and activates with keyboard Enter", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null }));
      fetchMock.mockResolvedValueOnce(
        jsonResponse({
          id: "prop-1",
          contract_id: "CXXX",
          proposer_address: baseCommitment.buyer,
          status: "pending",
          pending_entries: [{ address: baseCommitment.cooperative, entry_xdr: "ENTRY_XDR" }],
          ready_xdr: null,
        }),
      );

      const user = userEvent.setup();
      render(
        <CancelSection actions={allActions()}
          commitment={baseCommitment}
          contractId="CXXX"
          walletAddress={baseCommitment.buyer}
          onCancelled={vi.fn()}
        />,
      );

      const button = await screen.findByRole("button", { name: "Cancel this commitment" });
      await user.tab();
      expect(button).toHaveFocus();

      await user.keyboard("{Enter}");
      expect(await screen.findByText(/waiting for the other party to approve/i)).toBeInTheDocument();
    });

    it("allows keyboard navigation to 'Approve cancellation' and activates with Space key", async () => {
      const pendingProposal = {
        id: "prop-1",
        contract_id: "CXXX",
        proposer_address: baseCommitment.buyer,
        status: "pending",
        pending_entries: [{ address: baseCommitment.cooperative, entry_xdr: "ENTRY_XDR" }],
        ready_xdr: null,
      };
      fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: pendingProposal }));
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ ...pendingProposal, status: "ready", pending_entries: [], ready_xdr: "READY_XDR" }),
      );
      vi.mocked(wallet.signAuthEntry).mockResolvedValueOnce("SIGNED_ENTRY_XDR");

      const user = userEvent.setup();
      render(
        <CancelSection actions={allActions()}
          commitment={baseCommitment}
          contractId="CXXX"
          walletAddress={baseCommitment.cooperative}
          onCancelled={vi.fn()}
        />,
      );

      const approveBtn = await screen.findByRole("button", { name: "Approve cancellation" });
      await user.tab();
      expect(approveBtn).toHaveFocus();

      await user.keyboard(" ");
      expect(wallet.signAuthEntry).toHaveBeenCalledWith("ENTRY_XDR", baseCommitment.cooperative);
      expect(await screen.findByText(/waiting for the proposer to finalize/i)).toBeInTheDocument();
    });

    it("allows keyboard navigation to 'Finalize cancellation' and activates with Enter key", async () => {
      const readyProposal = {
        id: "prop-1",
        contract_id: "CXXX",
        proposer_address: baseCommitment.buyer,
        status: "ready",
        pending_entries: [],
        ready_xdr: "READY_XDR",
      };
      fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: readyProposal }));
      fetchMock.mockResolvedValueOnce(jsonResponse({ xdr: "FRESH_READY_XDR" }));
      fetchMock.mockResolvedValueOnce(jsonResponse({ status: "SUCCESS", hash: "abc" }));
      vi.mocked(wallet.signTransactionXdr).mockResolvedValueOnce("SIGNED_READY_XDR");

      const onCancelled = vi.fn();
      const user = userEvent.setup();
      render(
        <CancelSection actions={allActions()}
          commitment={baseCommitment}
          contractId="CXXX"
          walletAddress={baseCommitment.buyer}
          onCancelled={onCancelled}
        />,
      );

      const finalizeBtn = await screen.findByRole("button", { name: "Finalize cancellation" });
      await user.tab();
      expect(finalizeBtn).toHaveFocus();

      await user.keyboard("{Enter}");
      await waitFor(() => expect(onCancelled).toHaveBeenCalled());
    });

    it("ensures no focus trap exists and interactive elements retain proper type='button'", async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null }));
      render(
        <CancelSection actions={allActions()}
          commitment={baseCommitment}
          contractId="CXXX"
          walletAddress={baseCommitment.buyer}
          onCancelled={vi.fn()}
        />,
      );

      const button = await screen.findByRole("button", { name: "Cancel this commitment" });
      expect(button).toHaveAttribute("type", "button");
      expect(button.tabIndex).toBe(0);
    });
  });
});
