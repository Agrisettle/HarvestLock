import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TreasuryView } from "./TreasuryView";

describe("TreasuryView (#557)", () => {
  it("renders idle capital cost, yield comparison, and updates when rate changes", () => {
    const now = new Date("2026-03-15T00:00:00Z");
    const locked73DaysAgo = new Date(now.getTime() - 73 * 86_400_000).toISOString();

    render(
      <TreasuryView
        commitments={[
          { contractId: "C1", amount: 10000, lockedAtIso: locked73DaysAgo, status: "Funded" },
        ]}
        defaultCostOfCapitalPct={25}
        defaultEscrowYieldPct={10}
        now={now}
      />,
    );

    expect(screen.getAllByText("500").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("200").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("300").length).toBeGreaterThanOrEqual(1);

    fireEvent.change(screen.getByLabelText("Annual Cost of Capital (%)"), {
      target: { value: "50" },
    });
    expect(screen.getAllByText("1,000").length).toBeGreaterThanOrEqual(1);
  });
});
