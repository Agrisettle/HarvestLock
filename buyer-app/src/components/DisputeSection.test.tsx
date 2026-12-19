import { describe, it, expect, vi, beforeEach } from "vitest";
import { expectNoA11yViolations } from "../a11y";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DisputeSection } from "./DisputeSection";
import { disputeActionsFor, noActions } from "../testActions";
import type { CommitmentDetail } from "../api";
import * as wallet from "../wallet";

// Same mocking shape as CancelSection.test.tsx/ReassignBuyerSection.test.tsx
// -- no real Freighter extension exists in this environment; what's
// verified here is DisputeSection's own flag / propose / approve /
// finalize wiring, not Freighter itself.
vi.mock("../wallet", () => ({
  signAuthEntry: vi.fn(),
  signTransactionXdr: vi.fn(),
  signMessage: vi.fn(),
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
  // A disputed commitment also renders MediationThread (#582), which reads
  // /mediation on its own schedule. Answer it here, outside each test's
  // ordered queue, so it can't steal a proposal response.
  // MediationThread.test.tsx covers the thread itself.
  vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) =>
    String(args[0]).endsWith("/mediation")
      ? Promise.resolve(jsonResponse({ disputed: true, disputeDeadline: "1", entries: [] }))
      : (fetchMock as unknown as typeof fetch)(...args),
  );
  vi.mocked(wallet.signAuthEntry).mockReset();
  vi.mocked(wallet.signTransactionXdr).mockReset();
});

describe("DisputeSection", () => {
  it("renders nothing when no wallet is connected", () => {
    const { container } = render(
      <DisputeSection actions={disputeActionsFor(baseCommitment.status)} commitment={baseCommitment} contractId="CXXX" walletAddress={null} onDisputeChanged={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("renders no flag button at all for a connected wallet that isn't a party to the commitment", () => {
    const { container } = render(
      <DisputeSection actions={noActions()}
        commitment={baseCommitment}
        contractId="CXXX"
        walletAddress="GSOMEONE_UNRELATEDXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX"
        onDisputeChanged={vi.fn()}
      />,
    );

    // A non-party must not get a disabled flag button either: the role guard
    // returns null before any button is rendered. baseCommitment is "Locked",
    // so the absence is caused by the role check, not the status check.
    expect(screen.queryByRole("button", { name: /flag a dispute/i })).toBeNull();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders nothing while Draft -- flag_dispute()'s reachable range starts at Locked", () => {
    const draft = { ...baseCommitment, status: "Draft" };
    const { container } = render(
      <DisputeSection actions={disputeActionsFor(draft.status)} commitment={draft} contractId="CXXX" walletAddress={baseCommitment.buyer} onDisputeChanged={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the flag button for the warehouse operator too, not just buyer/cooperative", async () => {
    render(
      <DisputeSection actions={disputeActionsFor(baseCommitment.status)}
        commitment={baseCommitment}
        contractId="CXXX"
        walletAddress={baseCommitment.warehouse_operator}
        onDisputeChanged={vi.fn()}
      />,
    );
    expect(await screen.findByRole("button", { name: "Flag a dispute" })).toBeInTheDocument();
  });

  it("flagging builds, signs, and submits, then calls onDisputeChanged", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ xdr: "UNSIGNED_FLAG_XDR" })); // buildFlagDisputeTx
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "SUCCESS", hash: "abc" })); // submitTx
    vi.mocked(wallet.signTransactionXdr).mockResolvedValueOnce("SIGNED_FLAG_XDR");
    const onDisputeChanged = vi.fn();

    const user = userEvent.setup();
    render(
      <DisputeSection actions={disputeActionsFor(baseCommitment.status)}
        commitment={baseCommitment}
        contractId="CXXX"
        walletAddress={baseCommitment.cooperative}
        onDisputeChanged={onDisputeChanged}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Flag a dispute" }));

    await waitFor(() => expect(onDisputeChanged).toHaveBeenCalled());
    expect(wallet.signTransactionXdr).toHaveBeenCalledWith("UNSIGNED_FLAG_XDR", baseCommitment.cooperative);
    const buildCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/tx/flag-dispute"));
    expect(buildCall).toBeDefined();
    expect(String(buildCall?.[1]?.body)).toContain(baseCommitment.cooperative);
  });

  it("shows an error banner, not a crash, if flagging is rejected", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ xdr: "UNSIGNED_FLAG_XDR" }));
    vi.mocked(wallet.signTransactionXdr).mockRejectedValueOnce(new Error("User declined to sign"));

    const user = userEvent.setup();
    render(
      <DisputeSection actions={disputeActionsFor(baseCommitment.status)}
        commitment={baseCommitment}
        contractId="CXXX"
        walletAddress={baseCommitment.buyer}
        onDisputeChanged={vi.fn()}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Flag a dispute" }));
    expect(await screen.findByText("User declined to sign")).toBeInTheDocument();
  });

  it("once Disputed, shows the frozen message and a propose-resolution button, and proposing shows the waiting state", async () => {
    const disputed = { ...baseCommitment, status: "Disputed", dispute_pre_status: "Locked" };
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null })); // initial poll
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        id: "prop-1",
        contract_id: "CXXX",
        method: "resolve_dispute",
        proposer_address: baseCommitment.warehouse_operator,
        status: "pending",
        pending_entries: [
          { address: baseCommitment.buyer, entry_xdr: "BUYER_ENTRY_XDR" },
          { address: baseCommitment.cooperative, entry_xdr: "COOP_ENTRY_XDR" },
        ],
        ready_xdr: null,
      }),
    ); // proposeResolveDispute response

    const user = userEvent.setup();
    render(
      <DisputeSection actions={disputeActionsFor(disputed.status)}
        commitment={disputed}
        contractId="CXXX"
        walletAddress={baseCommitment.warehouse_operator}
        onDisputeChanged={vi.fn()}
      />,
    );

    expect(await screen.findByText(/every other action is frozen until it's resolved/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Propose resolving this dispute" }));

    expect(await screen.findByText(/waiting for the other two parties to approve/i)).toBeInTheDocument();
    const proposeCall = fetchMock.mock.calls.find(
      ([url, init]) =>
        String(url).endsWith("/tx/resolve-dispute/propose") && (init as RequestInit | undefined)?.method === "POST",
    );
    expect(proposeCall).toBeDefined();
    expect(String(proposeCall?.[1]?.body)).toContain(baseCommitment.warehouse_operator);
  });

  it("shows an approve button for a pending signer, and approving signs via signAuthEntry then waits for the remaining party", async () => {
    const disputed = { ...baseCommitment, status: "Disputed", dispute_pre_status: "Locked" };
    const pendingProposal = {
      id: "prop-1",
      contract_id: "CXXX",
      method: "resolve_dispute",
      proposer_address: baseCommitment.warehouse_operator,
      status: "pending",
      pending_entries: [
        { address: baseCommitment.buyer, entry_xdr: "BUYER_ENTRY_XDR" },
        { address: baseCommitment.cooperative, entry_xdr: "COOP_ENTRY_XDR" },
      ],
      ready_xdr: null,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: pendingProposal })); // initial poll
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        ...pendingProposal,
        pending_entries: [{ address: baseCommitment.cooperative, entry_xdr: "COOP_ENTRY_XDR" }],
      }),
    ); // sign response -- buyer's entry no longer pending, still waiting on cooperative

    vi.mocked(wallet.signAuthEntry).mockResolvedValueOnce("SIGNED_BUYER_ENTRY_XDR");

    const user = userEvent.setup();
    render(
      <DisputeSection actions={disputeActionsFor(disputed.status)}
        commitment={disputed}
        contractId="CXXX"
        walletAddress={baseCommitment.buyer}
        onDisputeChanged={vi.fn()}
      />,
    );

    const approveButton = await screen.findByRole("button", { name: "Approve resolution" });
    await user.click(approveButton);

    expect(wallet.signAuthEntry).toHaveBeenCalledWith("BUYER_ENTRY_XDR", baseCommitment.buyer);
    expect(await screen.findByText(/waiting for the remaining party to approve too/i)).toBeInTheDocument();
  });

  it.each(["cooperative", "warehouse_operator"] as const)(
    "lets the %s approve as a pending signer, not just the buyer",
    async (role) => {
      const approver = baseCommitment[role];
      const disputed = { ...baseCommitment, status: "Disputed", dispute_pre_status: "Locked" };
      const pendingProposal = {
        id: "prop-1",
        contract_id: "CXXX",
        method: "resolve_dispute",
        proposer_address: baseCommitment.buyer,
        status: "pending",
        pending_entries: [
          { address: approver, entry_xdr: `${role.toUpperCase()}_ENTRY_XDR` },
          { address: baseCommitment.buyer === approver ? baseCommitment.cooperative : baseCommitment.buyer, entry_xdr: "OTHER_ENTRY_XDR" },
        ],
        ready_xdr: null,
      };
      fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: pendingProposal }));
      fetchMock.mockResolvedValueOnce(jsonResponse({ ...pendingProposal, pending_entries: [] }));
      vi.mocked(wallet.signAuthEntry).mockResolvedValueOnce(`SIGNED_${role.toUpperCase()}_ENTRY`);

      const user = userEvent.setup();
      render(
        <DisputeSection actions={disputeActionsFor(disputed.status)}
          commitment={disputed}
          contractId="CXXX"
          walletAddress={approver}
          onDisputeChanged={vi.fn()}
        />,
      );

      await user.click(await screen.findByRole("button", { name: "Approve resolution" }));

      expect(wallet.signAuthEntry).toHaveBeenCalledWith(`${role.toUpperCase()}_ENTRY_XDR`, approver);
      const signCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/sign"));
      expect(String(signCall?.[1]?.body)).toContain(`SIGNED_${role.toUpperCase()}_ENTRY`);
      expect(String(signCall?.[1]?.body)).toContain(approver);
    },
  );

  it("words a split staged from mediation as a split, for the signer and the proposer (#582)", async () => {
    const disputed = { ...baseCommitment, status: "Disputed", dispute_pre_status: "Locked" };
    const splitProposal = {
      id: "prop-split",
      contract_id: "CXXX",
      method: "resolve_dispute_split",
      proposer_address: baseCommitment.buyer,
      status: "pending",
      pending_entries: [{ address: baseCommitment.cooperative, entry_xdr: "COOP_ENTRY_XDR" }],
      ready_xdr: null,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: splitProposal }));
    const { unmount } = render(
      <DisputeSection commitment={disputed} contractId="CXXX" walletAddress={baseCommitment.cooperative} actions={disputeActionsFor(disputed.status)} onDisputeChanged={vi.fn()} />,
    );
    expect(await screen.findByText(/A settlement offer was accepted in mediation/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve resolution" })).toBeInTheDocument();
    unmount();

    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: splitProposal }));
    render(<DisputeSection commitment={disputed} contractId="CXXX" walletAddress={baseCommitment.buyer} actions={disputeActionsFor(disputed.status)} onDisputeChanged={vi.fn()} />);
    expect(await screen.findByText("Settlement split proposed — waiting for the other party to approve.")).toBeInTheDocument();
  });

  it("shows a rejection banner and leaves the proposal untouched when the auth-entry signature is declined", async () => {
    const disputed = { ...baseCommitment, status: "Disputed", dispute_pre_status: "Locked" };
    const pendingProposal = {
      id: "prop-1",
      contract_id: "CXXX",
      method: "resolve_dispute",
      proposer_address: baseCommitment.buyer,
      status: "pending",
      pending_entries: [{ address: baseCommitment.cooperative, entry_xdr: "COOP_ENTRY_XDR" }],
      ready_xdr: null,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: pendingProposal }));
    vi.mocked(wallet.signAuthEntry).mockRejectedValueOnce(new Error("User declined access"));

    const user = userEvent.setup();
    render(
      <DisputeSection actions={disputeActionsFor(disputed.status)}
        commitment={disputed}
        contractId="CXXX"
        walletAddress={baseCommitment.cooperative}
        onDisputeChanged={vi.fn()}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Approve resolution" }));

    expect(await screen.findByText("User declined access")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve resolution" })).toBeEnabled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/sign"))).toBe(false);
  });

  it("shows a finalize button when ready and the connected wallet is the proposer, and finalizing signs + submits + calls onDisputeChanged", async () => {
    const disputed = { ...baseCommitment, status: "Disputed", dispute_pre_status: "Locked" };
    const readyProposal = {
      id: "prop-1",
      contract_id: "CXXX",
      method: "resolve_dispute",
      proposer_address: baseCommitment.cooperative,
      status: "ready",
      pending_entries: [],
      ready_xdr: "READY_XDR",
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: readyProposal })); // initial poll
    fetchMock.mockResolvedValueOnce(jsonResponse({ xdr: "FRESH_READY_XDR" })); // refresh-ready
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "SUCCESS", hash: "abc" })); // submitTx

    vi.mocked(wallet.signTransactionXdr).mockResolvedValueOnce("SIGNED_READY_XDR");
    const onDisputeChanged = vi.fn();

    const user = userEvent.setup();
    render(
      <DisputeSection actions={disputeActionsFor(disputed.status)}
        commitment={disputed}
        contractId="CXXX"
        walletAddress={baseCommitment.cooperative}
        onDisputeChanged={onDisputeChanged}
      />,
    );

    const finalizeButton = await screen.findByRole("button", { name: "Finalize resolution" });
    await user.click(finalizeButton);

    await waitFor(() => expect(onDisputeChanged).toHaveBeenCalled());
    expect(wallet.signTransactionXdr).toHaveBeenCalledWith("FRESH_READY_XDR", baseCommitment.cooperative);
    const submitCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/transactions/submit"));
    expect(submitCall).toBeDefined();
    expect(String(submitCall?.[1]?.body)).toContain("prop-1"); // completeProposalId included
  });

  it("shows a rejection banner and never submits when the finalize signature is declined", async () => {
    const disputed = { ...baseCommitment, status: "Disputed", dispute_pre_status: "Locked" };
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        proposal: {
          id: "prop-1",
          contract_id: "CXXX",
          method: "resolve_dispute",
          proposer_address: baseCommitment.cooperative,
          status: "ready",
          pending_entries: [],
          ready_xdr: "READY_XDR",
        },
      }),
    );
    fetchMock.mockResolvedValueOnce(jsonResponse({ xdr: "FRESH_READY_XDR" }));
    vi.mocked(wallet.signTransactionXdr).mockRejectedValueOnce(new Error("User declined to sign"));

    const user = userEvent.setup();
    render(
      <DisputeSection actions={disputeActionsFor(disputed.status)}
        commitment={disputed}
        contractId="CXXX"
        walletAddress={baseCommitment.cooperative}
        onDisputeChanged={vi.fn()}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Finalize resolution" }));

    expect(await screen.findByText("User declined to sign")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/transactions/submit"))).toBe(false);
  });

  it("keeps the ready proposal on screen until a 202 PENDING finalize settles", async () => {
    const disputed = { ...baseCommitment, status: "Disputed", dispute_pre_status: "Locked" };
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        proposal: {
          id: "prop-1",
          contract_id: "CXXX",
          method: "resolve_dispute",
          proposer_address: baseCommitment.cooperative,
          status: "ready",
          pending_entries: [],
          ready_xdr: "READY_XDR",
        },
      }),
    );
    fetchMock.mockResolvedValueOnce(jsonResponse({ xdr: "FRESH_READY_XDR" }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ status: "PENDING", hash: "hash123" }), // submit returns 202
    );
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "SUCCESS", hash: "hash123" }));
    vi.mocked(wallet.signTransactionXdr).mockResolvedValueOnce("SIGNED_READY_XDR");
    const onDisputeChanged = vi.fn();

    const user = userEvent.setup();
    render(
      <DisputeSection actions={disputeActionsFor(disputed.status)}
        commitment={disputed}
        contractId="CXXX"
        walletAddress={baseCommitment.cooperative}
        onDisputeChanged={onDisputeChanged}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Finalize resolution" }));

    await waitFor(() => expect(onDisputeChanged).toHaveBeenCalled());
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/transactions/hash123"))).toBe(true);
  });

  it("labels the group, and the flag button is keyboard-activatable with no axe violations", async () => {
    const { container } = render(
      <DisputeSection actions={disputeActionsFor(baseCommitment.status)}
        commitment={baseCommitment}
        contractId="CXXX"
        walletAddress={baseCommitment.buyer}
        onDisputeChanged={vi.fn()}
      />,
    );
    const btn = await screen.findByRole("button", { name: "Flag a dispute" });
    expect(btn).toHaveAttribute("type", "button");
    expect(screen.getByRole("group", { name: "Dispute" })).toBeInTheDocument();
    await expectNoA11yViolations(container);
  });
});
