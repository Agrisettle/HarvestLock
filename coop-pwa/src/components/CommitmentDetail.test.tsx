import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CommitmentDetail } from "./CommitmentDetail";
import type { CommitmentDetail as CommitmentDetailType } from "../api";
import { expectNoA11yViolations } from "../a11y";
import type { ActionsState } from "../availableActions";
import { ready } from "../testActions";

// The component asks the API what the wallet may do (issue #607). These
// tests are about rendering, so the answer is injected per test instead of
// going through fetch; the default is "nothing allowed".
const actionState = vi.hoisted(() => ({ current: { state: "idle" } as ActionsState }));
vi.mock("../availableActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../availableActions")>()),
  useAvailableActions: () => actionState.current,
}));
beforeEach(() => {
  actionState.current = ready([]);
});

const baseCommitment: CommitmentDetailType = {
  status: "Locked",
  buyer: "GBUYERADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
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

// Defaults for the write-path props every test doesn't specifically
// exercise — a no-op wallet-less viewer, matching how most of these
// tests care about read-only rendering, not the claim flow.
const noopProps = {
  walletAddress: null as string | null,
  onClaim: vi.fn(),
  claimingTranche: null as 1 | 2 | null,
  claimError: null as string | null,
  onCancelled: vi.fn(),
  onReassigned: vi.fn(),
  onDisputeChanged: vi.fn(),
};

describe("CommitmentDetail", () => {
  it("formats bps as a percentage", () => {
    render(<CommitmentDetail commitment={baseCommitment} contractId="CXXX" {...noopProps} />);
    expect(screen.getByText("15.00%")).toBeInTheDocument();
    expect(screen.getByText("20.00%")).toBeInTheDocument();
  });

  it("shows 'not yet opened' for a deadline of 0, not an epoch date", () => {
    render(<CommitmentDetail commitment={baseCommitment} contractId="CXXX" {...noopProps} />);
    // Both tranches share this fixture's un-opened state.
    expect(screen.getAllByText("not yet opened")).toHaveLength(2);
  });

  it("formats a real deadline in UTC with an explicit timezone label", () => {
    const commitment = { ...baseCommitment, advance1_deadline: "1788245397" };
    render(<CommitmentDetail commitment={commitment} contractId="CXXX" {...noopProps} />);
    expect(screen.queryByText("1788245397")).not.toBeInTheDocument();
    expect(screen.getByText("1 Sept 2026, 06:49 UTC")).toBeInTheDocument();
  });

  it("reflects claimed vs. expired vs. pending tranche state distinctly", () => {
    const commitment = {
      ...baseCommitment,
      advance1_claimed: true,
      advance2_expired: true,
    };
    render(<CommitmentDetail commitment={commitment} contractId="CXXX" {...noopProps} />);
    expect(screen.getByText("claimed")).toBeInTheDocument();
    expect(screen.getByText("expired, reclaimable")).toBeInTheDocument();
  });

  it("renders the current status badge", async () => {
    const { container } = render(<CommitmentDetail commitment={{ ...baseCommitment, status: "Settled" }} contractId="CXXX" {...noopProps} />);
    expect(screen.getByText("Settled")).toHaveAttribute("data-status", "Settled");
    await expectNoA11yViolations(container);
  });
});

describe("CommitmentDetail's claim action", () => {
  it("shows no Action column when no wallet is connected", () => {
    render(<CommitmentDetail commitment={baseCommitment} contractId="CXXX" {...noopProps} />);
    expect(screen.queryByText("Action")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Claim" })).not.toBeInTheDocument();
  });

  it("shows no Action column when the connected wallet isn't the cooperative", () => {
    render(
      <CommitmentDetail
        commitment={baseCommitment}
        contractId="CXXX"
        {...noopProps}
        walletAddress={baseCommitment.buyer}
      />,
    );
    expect(screen.queryByText("Action")).not.toBeInTheDocument();
  });

  it("shows the total in USDC units and the claim window in hours, not raw stroops/seconds", () => {
    render(<CommitmentDetail commitment={baseCommitment} contractId="CXXX" {...noopProps} walletAddress={null} />);
    expect(screen.getByText("100.00")).toBeInTheDocument();
    expect(screen.getByText("1 hour")).toBeInTheDocument();
  });

  it("offers Claim for an open, unclaimed, unexpired tranche when connected as the cooperative", async () => {
    actionState.current = ready(["claim_advance_1"]);
    const futureDeadline = String(Math.floor(Date.now() / 1000) + 3600);
    const commitment = { ...baseCommitment, advance1_deadline: futureDeadline };
    const { container } = render(
      <CommitmentDetail
        commitment={commitment}
        contractId="CXXX"
        {...noopProps}
        walletAddress={baseCommitment.cooperative}
      />,
    );
    expect(screen.getByRole("button", { name: "Claim" })).toBeInTheDocument();
    await expectNoA11yViolations(container);
  });

  it("does not offer Claim for a tranche that hasn't opened yet (deadline 0)", () => {
    render(
      <CommitmentDetail
        commitment={baseCommitment}
        contractId="CXXX"
        {...noopProps}
        walletAddress={baseCommitment.cooperative}
      />,
    );
    expect(screen.queryByRole("button", { name: "Claim" })).not.toBeInTheDocument();
  });

  it("does not offer Claim for an already-claimed tranche", () => {
    const pastDeadline = String(Math.floor(Date.now() / 1000) + 3600);
    const commitment = { ...baseCommitment, advance1_deadline: pastDeadline, advance1_claimed: true };
    render(
      <CommitmentDetail
        commitment={commitment}
        contractId="CXXX"
        {...noopProps}
        walletAddress={baseCommitment.cooperative}
      />,
    );
    expect(screen.queryByRole("button", { name: "Claim" })).not.toBeInTheDocument();
  });

  it("does not offer Claim once the deadline has passed", () => {
    const pastDeadline = String(Math.floor(Date.now() / 1000) - 3600);
    const commitment = { ...baseCommitment, advance1_deadline: pastDeadline };
    render(
      <CommitmentDetail
        commitment={commitment}
        contractId="CXXX"
        {...noopProps}
        walletAddress={baseCommitment.cooperative}
      />,
    );
    expect(screen.queryByRole("button", { name: "Claim" })).not.toBeInTheDocument();
  });

  it("calls onClaim(1) when Advance 1's Claim button is clicked", async () => {
    actionState.current = ready(["claim_advance_1"]);
    const futureDeadline = String(Math.floor(Date.now() / 1000) + 3600);
    const commitment = { ...baseCommitment, advance1_deadline: futureDeadline };
    const onClaim = vi.fn();
    const user = userEvent.setup();
    render(
      <CommitmentDetail
        commitment={commitment}
        contractId="CXXX"
        {...noopProps}
        walletAddress={baseCommitment.cooperative}
        onClaim={onClaim}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Claim" }));
    expect(onClaim).toHaveBeenCalledWith(1);
  });

  it("shows 'Claiming…' and disables the button for the tranche being claimed", () => {
    actionState.current = ready(["claim_advance_1"]);
    const futureDeadline = String(Math.floor(Date.now() / 1000) + 3600);
    const commitment = { ...baseCommitment, advance1_deadline: futureDeadline };
    render(
      <CommitmentDetail
        commitment={commitment}
        contractId="CXXX"
        {...noopProps}
        walletAddress={baseCommitment.cooperative}
        claimingTranche={1}
      />,
    );
    const button = screen.getByRole("button", { name: "Claiming…" });
    expect(button).toBeDisabled();
  });

  it("renders a claim error banner when one is passed", () => {
    render(
      <CommitmentDetail
        commitment={baseCommitment}
        contractId="CXXX"
        {...noopProps}
        walletAddress={baseCommitment.cooperative}
        claimError="something went wrong"
      />,
    );
    expect(screen.getByText(/something went wrong/)).toBeInTheDocument();
  });
});

describe("CommitmentDetail's claim buttons for a screen reader (#82)", () => {
  it("says which advance each button claims when both are open", async () => {
    actionState.current = ready(["claim_advance_1", "claim_advance_2"]);
    const open = String(Math.floor(Date.now() / 1000) + 3600);
    const onClaim = vi.fn();
    const user = userEvent.setup();
    const { container } = render(
      <CommitmentDetail
        commitment={{ ...baseCommitment, advance1_deadline: open, advance2_deadline: open }}
        contractId="CXXX"
        {...noopProps}
        walletAddress={baseCommitment.cooperative}
        onClaim={onClaim}
      />,
    );
    expect(screen.getByRole("button", { name: "Claim", description: "Advance 1" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Claim", description: "Advance 2" }));
    expect(onClaim).toHaveBeenCalledWith(2);
    await expectNoA11yViolations(container);
  });
});

describe("CommitmentDetail's keyboard focus around a claim (#81)", () => {
  const open = String(Math.floor(Date.now() / 1000) + 3600);
  const claimable = { ...baseCommitment, advance1_deadline: open };
  const detail = (over: Partial<Parameters<typeof CommitmentDetail>[0]> = {}) => (
    <CommitmentDetail
      commitment={claimable}
      contractId="CXXX"
      {...noopProps}
      walletAddress={baseCommitment.cooperative}
      {...over}
    />
  );

  it("moves focus to the tranche table when the claimed button goes away", () => {
    actionState.current = ready(["claim_advance_1"]);
    const { rerender } = render(detail());
    screen.getByRole("button", { name: "Claim" }).focus();
    rerender(detail({ claimingTranche: 1 }));
    // Once claimed, the API stops offering the claim, so the button goes away.
    actionState.current = ready([]);
    rerender(detail({ commitment: { ...claimable, advance1_claimed: true } }));
    expect(screen.getByRole("region", { name: "Tranche schedule" })).toHaveFocus();
  });

  it("leaves focus alone when the user has moved on while the claim ran", () => {
    actionState.current = ready(["claim_advance_1"]);
    const { rerender } = render(detail());
    screen.getByRole("button", { name: "Claim" }).focus();
    rerender(detail({ claimingTranche: 1 }));
    const elsewhere = screen.getAllByRole("button", { name: "Copy" })[0]!;
    elsewhere.focus();
    rerender(detail({ commitment: { ...claimable, advance1_claimed: true } }));
    expect(elsewhere).toHaveFocus();
  });

  it("does not take focus when the page first loads", () => {
    render(detail());
    expect(document.body).toHaveFocus();
  });
});
