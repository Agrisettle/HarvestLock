import { describe, it, expect } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { FxScenarioSimulator, describeMove } from "./FxScenarioSimulator";
import { expectNoA11yViolations } from "../a11y";

// The contract's worked example: ₦1,000,000 at 66_700_000_000 is 667 USDC,
// against 650 USDC escrowed.
const props = {
  denominatedAmount: 10_000_000_000_000n,
  price: 66_700_000_000n,
  priceAsset: "NGN",
  escrowed: 6_500_000_000n,
  settlementBps: 10_000,
};

describe("describeMove", () => {
  it("names the direction and size of the move", () => {
    expect(describeMove(-30, "NGN")).toBe("NGN weakens 30%");
    expect(describeMove(10, "NGN")).toBe("NGN strengthens 10%");
    expect(describeMove(0, "NGN")).toBe("NGN unchanged");
  });
});

describe("FxScenarioSimulator (issue #576)", () => {
  it("lists today's rate and the ±10/30/50% scenarios with each party's payout", () => {
    render(<FxScenarioSimulator {...props} />);
    const table = screen.getByRole("table");
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getByRole("rowheader").textContent)).toEqual([
      "NGN unchanged",
      "NGN weakens 50%",
      "NGN weakens 30%",
      "NGN weakens 10%",
      "NGN strengthens 10%",
      "NGN strengthens 30%",
      "NGN strengthens 50%",
    ]);
    const unchanged = within(rows[0]).getAllByRole("cell");
    expect(unchanged[0]).toHaveTextContent("667.00 (1,000,000.00 NGN)");
    expect(unchanged[1]).toHaveTextContent("667.00");
    expect(unchanged[2]).toHaveTextContent("tops up 17.00");
    const halved = within(rows[1]).getAllByRole("cell");
    expect(halved[0]).toHaveTextContent("333.50 (1,000,000.00 NGN)");
    expect(halved[2]).toHaveTextContent("refunded 316.50");
    expect(within(rows[6]).getAllByRole("cell")[2]).toHaveTextContent("tops up 350.50");
  });

  it("recomputes the headline figure as the slider moves", () => {
    render(<FxScenarioSimulator {...props} />);
    const slider = screen.getByRole("slider", { name: /Move/ });
    expect(slider).toHaveAttribute("aria-valuetext", "NGN weakens 30%");
    expect(screen.getByText(/With the NGN weakens 30%/)).toHaveTextContent("refunded 183.10");

    fireEvent.change(slider, { target: { value: "50" } });
    expect(slider).toHaveAttribute("aria-valuetext", "NGN strengthens 50%");
    expect(screen.getByText(/With the NGN strengthens 50%/)).toHaveTextContent(
      "the cooperative receives 1,000.50 in the settlement token (1,000,000.00 NGN); the buyer tops up 350.50",
    );
    const current = screen.getAllByRole("row").filter((r) => r.getAttribute("aria-current") === "true");
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveTextContent("NGN strengthens 50%");
  });

  it("goes to the slider's extremes without breaking", () => {
    render(<FxScenarioSimulator {...props} />);
    const slider = screen.getByRole("slider", { name: /Move/ });
    fireEvent.change(slider, { target: { value: "-90" } });
    expect(screen.getByText(/With the NGN weakens 90%/)).toHaveTextContent("refunded 583.30");
    fireEvent.change(slider, { target: { value: "200" } });
    expect(screen.getByText(/With the NGN strengthens 200%/)).toHaveTextContent("tops up 1,351.00");
  });

  it("says when the conversion matches escrow exactly", () => {
    render(<FxScenarioSimulator {...props} escrowed={6_670_000_000n} initialMovePct={0} />);
    expect(screen.getByText(/With the NGN unchanged/)).toHaveTextContent("no top-up or refund");
  });

  it("has no axe violations", async () => {
    const { container } = render(<FxScenarioSimulator {...props} />);
    await expectNoA11yViolations(container);
  });
});
