import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BreakClauseSection } from "./BreakClauseSection";
import type { CommitmentDetail } from "../api";
import type { BreakClauseConfig } from "../breakClause";
import { expectNoA11yViolations } from "../a11y";

const apiMocks = vi.hoisted(() => ({
  getBreakClause: vi.fn(),
  buildExerciseBreakClauseTx: vi.fn(),
  notifyBreakClauseCounterparty: vi.fn(),
  submitTx: vi.fn(),
}));

const walletMocks = vi.hoisted(() => ({
  signTransactionXdr: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  getBreakClause: apiMocks.getBreakClause,
  buildExerciseBreakClauseTx: apiMocks.buildExerciseBreakClauseTx,
  notifyBreakClauseCounterparty: apiMocks.notifyBreakClauseCounterparty,
  submitTx: apiMocks.submitTx,
}));

vi.mock("../wallet", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../wallet")>()),
  signTransactionXdr: walletMocks.signTransactionXdr,
}));

const BUYER = "GBUYERADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const COOP = "GCOOPADDRESSXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";

const commitment: CommitmentDetail = {
  status: "Locked",
  buyer: BUYER,
  cooperative: COOP,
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
  advance1_claimed: true,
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

const activeConfig: BreakClauseConfig = {
  enabled: true,
  penaltyBps: 500,
  availableUntilSecs: "1800000000",
  exercised: false,
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Buyer app BreakClauseSection (#628)", () => {
  it("shows exact contract-matched penalty, requires a typed reason, signs exit, and notifies counterparty", async () => {
    const user = userEvent.setup();
    const onBreakExercised = vi.fn();
    apiMocks.buildExerciseBreakClauseTx.mockResolvedValue({
      xdr: "UNSIGNED_BREAK_XDR",
      penaltyAmount: "42500000",
    });
    walletMocks.signTransactionXdr.mockResolvedValue("SIGNED_BREAK_XDR");
    apiMocks.submitTx.mockResolvedValue({ hash: "TXBREAK01", status: "SUCCESS" });
    apiMocks.notifyBreakClauseCounterparty.mockResolvedValue({ notified: true });

    const { container } = render(
      <BreakClauseSection
        commitment={commitment}
        contractId="CBREAK1"
        walletAddress={BUYER}
        initialConfig={activeConfig}
        nowSecs={() => 1790000000}
        onBreakExercised={onBreakExercised}
      />,
    );

    // 100 total - 15% advance 1 = 85 remaining; 5% penalty = 4.25; net = 80.75
    expect(screen.getByTestId("break-clause-penalty")).toHaveTextContent("4.25");
    expect(screen.getByTestId("break-clause-remaining")).toHaveTextContent("85.00");
    expect(screen.getByTestId("break-clause-net")).toHaveTextContent("80.75");
    await expectNoA11yViolations(container);

    await user.click(screen.getByRole("button", { name: "Exercise break clause" }));
    const confirmBtn = screen.getByRole("button", { name: "Confirm break-clause exit" });
    expect(confirmBtn).toBeDisabled();

    const reasonInput = screen.getByLabelText(/Reason for exercising break clause/i);
    await user.type(reasonInput, "short");
    expect(confirmBtn).toBeDisabled();

    await user.clear(reasonInput);
    await user.type(reasonInput, "Buyer processing facility closed due to storm damage");
    expect(confirmBtn).toBeEnabled();

    await user.click(confirmBtn);

    await waitFor(() => {
      expect(apiMocks.buildExerciseBreakClauseTx).toHaveBeenCalledWith(
        "CBREAK1",
        BUYER,
        "Buyer processing facility closed due to storm damage",
      );
    });
    expect(walletMocks.signTransactionXdr).toHaveBeenCalledWith("UNSIGNED_BREAK_XDR", BUYER);
    expect(apiMocks.submitTx).toHaveBeenCalledWith("SIGNED_BREAK_XDR", "CBREAK1");
    expect(apiMocks.notifyBreakClauseCounterparty).toHaveBeenCalledWith("CBREAK1", {
      exercisedBy: BUYER,
      counterparty: COOP,
      penaltyAmount: "42500000",
      reason: "Buyer processing facility closed due to storm damage",
      txHash: "TXBREAK01",
    });
    expect(onBreakExercised).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Break clause exercised and counterparty notified/i)).toBeInTheDocument();
  });

  it("hides the break option when the break-clause window has expired", () => {
    const { container } = render(
      <BreakClauseSection
        commitment={commitment}
        contractId="CBREAK1"
        walletAddress={BUYER}
        initialConfig={activeConfig}
        nowSecs={() => 1800000001}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
