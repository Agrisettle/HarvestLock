import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { FxScenarioSection } from "./FxScenarioSection";
import type { CommitmentDetail } from "../api";
import { expectNoA11yViolations } from "../a11y";

const CONTRACT_ID = "CDJGUBCZIDNNWXW2I5PQ6AIOTRR34ISWIZCUK2QDF5XURZANDAVJLMQY";

// The contract's resolve_fx_shortfall worked example: ₦1,000,000 at price
// 66_700_000_000 (decimals 14) is 667 USDC, against 650 USDC escrowed.
const base: CommitmentDetail = {
  status: "Locked",
  buyer: "GBUYER",
  cooperative: "GCOOP",
  warehouse_operator: "GWH",
  token: "CTOKEN",
  total_amount: "6500000000",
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

const ngnConfig = {
  oracleContract: "CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W",
  priceAsset: "NGN",
  maxAgeSecs: "86400",
  denominatedAmount: "10000000000000",
};

function json(body: unknown, status = 200): Response {
  return {
    ok: status < 400,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function withLiveRate() {
  vi.mocked(fetch)
    .mockResolvedValueOnce(json({ config: ngnConfig }))
    .mockResolvedValueOnce(json({ price: "66700000000", timestamp: "1795000000" }));
}

describe("FxScenarioSection (issue #576)", () => {
  it("renders nothing for a plain deal with no oracle config", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(json({ config: null }));
    const { container } = render(<FxScenarioSection commitment={base} contractId={CONTRACT_ID} />);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("shows the cooperative its fixed naira amount and each party's payout at ±10/30/50%", async () => {
    withLiveRate();
    const { container } = render(<FxScenarioSection commitment={base} contractId={CONTRACT_ID} />);

    expect(await screen.findByText(/You are owed 1,000,000.00 NGN whatever the exchange rate does/)).toBeInTheDocument();
    const rows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(7);
    expect(within(rows[0]).getByRole("rowheader")).toHaveTextContent("NGN unchanged");
    expect(rows[0]).toHaveTextContent("tops up 17.00");
    expect(within(rows[1]).getByRole("rowheader")).toHaveTextContent("NGN weakens 50%");
    expect(within(rows[1]).getAllByRole("cell")[0]).toHaveTextContent("333.50 (1,000,000.00 NGN)");
    expect(rows[1]).toHaveTextContent("is refunded 316.50");
    expect(within(rows[6]).getByRole("rowheader")).toHaveTextContent("NGN strengthens 50%");
    expect(rows[6]).toHaveTextContent("tops up 350.50");
    expect(fetch).toHaveBeenLastCalledWith(`http://localhost:3000/commitments/${CONTRACT_ID}/oracle-rate`);
    await expectNoA11yViolations(container);
  });

  it("updates the headline as the slider moves, extremes included", async () => {
    withLiveRate();
    render(<FxScenarioSection commitment={base} contractId={CONTRACT_ID} />);
    const slider = await screen.findByRole("slider", { name: /Move/ });
    expect(screen.getByText(/With the NGN weakens 30%/)).toHaveTextContent("the buyer is refunded 183.10");

    fireEvent.change(slider, { target: { value: "-90" } });
    expect(slider).toHaveAttribute("aria-valuetext", "NGN weakens 90%");
    expect(screen.getByText(/With the NGN weakens 90%/)).toHaveTextContent(
      "you receive 66.70 in the settlement token (1,000,000.00 NGN); the buyer is refunded 583.30",
    );

    fireEvent.change(slider, { target: { value: "200" } });
    expect(screen.getByText(/With the NGN strengthens 200%/)).toHaveTextContent("the buyer tops up 1,351.00");
  });

  it("uses the real settlement_bps once delivered", async () => {
    withLiveRate();
    render(
      <FxScenarioSection commitment={{ ...base, status: "Delivered", settlement_bps: 9_000 }} contractId={CONTRACT_ID} />,
    );
    expect(await screen.findByText(/You are owed 900,000.00 NGN/)).toBeInTheDocument();
    // 900,000 NGN at today's rate is 600.30 against 650 escrowed.
    expect(screen.getByRole("row", { name: /NGN unchanged/ })).toHaveTextContent("is refunded 49.70");
  });

  it("says why there are no scenarios when the live quote is unavailable", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(json({ config: ngnConfig }))
      .mockResolvedValueOnce(json({ error: "OracleStale" }, 409));
    render(<FxScenarioSection commitment={base} contractId={CONTRACT_ID} />);
    expect(await screen.findByText(/Live NGN rate unavailable right now/)).toBeInTheDocument();
    expect(screen.queryByRole("slider")).not.toBeInTheDocument();
  });

  it("shows the real settled figure, with no live read, once fx_resolved", () => {
    render(
      <FxScenarioSection
        commitment={{ ...base, status: "Delivered", fx_resolved: true, fx_adjusted_total: "6670000000" }}
        contractId={CONTRACT_ID}
      />,
    );
    expect(screen.getByText("Settled at the real rate: 667.00 in the settlement token.")).toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("renders nothing and reads nothing for a cancelled commitment", () => {
    const { container } = render(<FxScenarioSection commitment={{ ...base, status: "Cancelled" }} contractId={CONTRACT_ID} />);
    expect(container).toBeEmptyDOMElement();
    expect(fetch).not.toHaveBeenCalled();
  });
});
