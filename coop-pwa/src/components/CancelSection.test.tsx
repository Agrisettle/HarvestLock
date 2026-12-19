import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CancelSection } from "./CancelSection";
import { allActions, noActions } from "../testActions";
import type { CommitmentDetail } from "../api";
import * as wallet from "../wallet";
import { expectNoA11yViolations } from "../a11y";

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

afterEach(() => {
  vi.useRealTimers();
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
      <CancelSection actions={noActions()} commitment={delivered} contractId="CXXX" walletAddress={baseCommitment.cooperative} onCancelled={vi.fn()} />,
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
        proposer_address: baseCommitment.cooperative,
        status: "pending",
        pending_entries: [{ address: baseCommitment.buyer, entry_xdr: "ENTRY_XDR" }],
        ready_xdr: null,
      }),
    ); // proposeCancel response

    const user = userEvent.setup();
    const { container } = render(
      <CancelSection actions={allActions()}
        commitment={baseCommitment}
        contractId="CXXX"
        walletAddress={baseCommitment.cooperative}
        onCancelled={vi.fn()}
      />,
    );

    const proposeButton = await screen.findByRole("button", { name: "Cancel this commitment" });
    await user.click(proposeButton);

    expect(await screen.findByText(/waiting for the other party to approve/i)).toBeInTheDocument();
    const proposeCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/tx/cancel/propose"));
    expect(proposeCall).toBeDefined();
    await expectNoA11yViolations(container);
  });

  it("shows an approve button when the connected wallet has a pending entry, and approving signs it via signAuthEntry", async () => {
    const pendingProposal = {
      id: "prop-1",
      contract_id: "CXXX",
      proposer_address: baseCommitment.cooperative,
      status: "pending",
      pending_entries: [{ address: baseCommitment.buyer, entry_xdr: "ENTRY_XDR" }],
      ready_xdr: null,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: pendingProposal })); // initial poll
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ...pendingProposal, status: "ready", pending_entries: [], ready_xdr: "READY_XDR" }),
    ); // sign response, now ready

    vi.mocked(wallet.signAuthEntry).mockResolvedValueOnce("SIGNED_ENTRY_XDR");

    const user = userEvent.setup();
    render(
      <CancelSection actions={allActions()} commitment={baseCommitment} contractId="CXXX" walletAddress={baseCommitment.buyer} onCancelled={vi.fn()} />,
    );

    const approveButton = await screen.findByRole("button", { name: "Approve cancellation" });
    await user.click(approveButton);

    expect(wallet.signAuthEntry).toHaveBeenCalledWith("ENTRY_XDR", baseCommitment.buyer);
    // Now ready, but this viewer isn't the proposer -- they wait, they
    // don't get a Finalize button (only the proposer does).
    expect(await screen.findByText(/waiting for the proposer to finalize/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Finalize cancellation" })).not.toBeInTheDocument();
  });

  it("shows a finalize button when ready and the connected wallet is the proposer, and finalizing signs + submits + calls onCancelled", async () => {
    const readyProposal = {
      id: "prop-1",
      contract_id: "CXXX",
      proposer_address: baseCommitment.cooperative,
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
    const { container } = render(
      <CancelSection actions={allActions()}
        commitment={baseCommitment}
        contractId="CXXX"
        walletAddress={baseCommitment.cooperative}
        onCancelled={onCancelled}
      />,
    );

    const finalizeButton = await screen.findByRole("button", { name: "Finalize cancellation" });
    await user.click(finalizeButton);

    await waitFor(() => expect(onCancelled).toHaveBeenCalled());
    expect(wallet.signTransactionXdr).toHaveBeenCalledWith("FRESH_READY_XDR", baseCommitment.cooperative);
    const submitCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/transactions/submit"));
    expect(submitCall).toBeDefined();
    expect(String(submitCall?.[1]?.body)).toContain("prop-1"); // completeProposalId included
    await expectNoA11yViolations(container);
  });

  it("stops the 10-second proposal poll once it becomes this viewer's own turn to finalize", async () => {
    // Only the interval is faked: the initial fetch and the findBy* helpers
    // still run on real timers and microtasks.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

    const pendingProposal = {
      id: "prop-1",
      contract_id: "CXXX",
      proposer_address: baseCommitment.cooperative,
      status: "pending",
      pending_entries: [{ address: baseCommitment.buyer, entry_xdr: "ENTRY_XDR" }],
      ready_xdr: null,
    };
    const readyProposal = { ...pendingProposal, status: "ready", pending_entries: [], ready_xdr: "READY_XDR" };
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: pendingProposal })); // initial load

    render(
      <CancelSection actions={allActions()}
        commitment={baseCommitment}
        contractId="CXXX"
        walletAddress={baseCommitment.cooperative}
        onCancelled={vi.fn()}
      />,
    );

    // Waiting on the other party: the poll is running.
    expect(await screen.findByText(/waiting for the other party to approve/i)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    // The other party approves in the background; the next poll sees "ready".
    fetchMock.mockResolvedValue(jsonResponse({ proposal: readyProposal }));
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });

    expect(await screen.findByRole("button", { name: "Finalize cancellation" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Now it's this viewer's turn to act, so nothing should poll any more.
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows an error banner, not a crash, if approving is rejected", async () => {
    const pendingProposal = {
      id: "prop-1",
      contract_id: "CXXX",
      proposer_address: baseCommitment.cooperative,
      status: "pending",
      pending_entries: [{ address: baseCommitment.buyer, entry_xdr: "ENTRY_XDR" }],
      ready_xdr: null,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: pendingProposal }));
    vi.mocked(wallet.signAuthEntry).mockRejectedValueOnce(new Error("User declined to sign"));

    const user = userEvent.setup();
    render(
      <CancelSection actions={allActions()} commitment={baseCommitment} contractId="CXXX" walletAddress={baseCommitment.buyer} onCancelled={vi.fn()} />,
    );

    const approveButton = await screen.findByRole("button", { name: "Approve cancellation" });
    await user.click(approveButton);

    expect(await screen.findByText("User declined to sign")).toBeInTheDocument();
  });
});
