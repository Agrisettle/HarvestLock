import { describe, it, expect } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { StandingBadge, type PartyStanding } from "./StandingBadge";

const goodStanding: PartyStanding = {
  address: "GBUYER1",
  strike_count: 0,
  barred: false,
  barred_reason: null,
  barred_at: null,
};

const barredStanding: PartyStanding = {
  address: "GBUYER2",
  strike_count: 1,
  barred: true,
  barred_reason: "buyer_default",
  barred_at: "2026-01-01T00:00:00Z",
};

const struckStanding: PartyStanding = {
  address: "GCOOP1",
  strike_count: 2,
  barred: false,
  barred_reason: null,
  barred_at: null,
};

describe("StandingBadge", () => {
  it("shows good standing for clean address", async () => {
    render(
      <StandingBadge address="GBUYER1" fetchStanding={async () => goodStanding} />,
    );
    await waitFor(() => {
      expect(screen.getByText("Good standing")).toBeDefined();
    });
  });

  it("shows barred badge with reason in the accessible label", async () => {
    render(
      <StandingBadge address="GBUYER2" fetchStanding={async () => barredStanding} />,
    );
    await waitFor(() => {
      expect(screen.getByText("Barred")).toBeDefined();
    });
    const badge = screen.getByRole("status");
    expect(badge.getAttribute("aria-label")).toContain("buyer_default");
  });

  it("shows strike count when not barred but struck", async () => {
    render(
      <StandingBadge address="GCOOP1" fetchStanding={async () => struckStanding} />,
    );
    await waitFor(() => {
      expect(screen.getByText("2 strikes")).toBeDefined();
    });
  });

  it("renders nothing on fetch error", async () => {
    const { container } = render(
      <StandingBadge
        address="GFAIL"
        fetchStanding={async () => { throw new Error("network"); }}
      />,
    );
    await waitFor(() => {
      expect(container.querySelector(".standing-badge")).toBeNull();
    });
  });

  it("has accessible badge text for good standing", async () => {
    render(
      <StandingBadge address="GBUYER1" fetchStanding={async () => goodStanding} />,
    );
    await waitFor(() => {
      const badge = screen.getByRole("status");
      expect(badge.getAttribute("aria-label")).toContain("Good standing");
    });
  });
});
