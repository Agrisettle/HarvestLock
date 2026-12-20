import { describe, it, expect } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { CommitmentPortal, type CommitmentView } from "./CommitmentPortal";

const mockView: CommitmentView = {
  status: "Settled",
  buyer: "GBUYERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  cooperative: "GCOOPAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  warehouse_operator: "GWAREAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  total_amount: "10000000",
  created_at: "1700000000",
  delivery_deadline: "1710000000",
  advance1_bps: 2000,
  advance2_bps: 1000,
  settlement_bps: 10000,
  advance1_claimed: true,
  advance2_claimed: false,
  remainder_funded: true,
};

describe("CommitmentPortal", () => {
  it("renders from chain data alone with the API down", async () => {
    const fetchCommitment = async () => mockView;

    render(
      <CommitmentPortal
        contractId="CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        fetchCommitment={fetchCommitment}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Settled", { selector: ".portal-status" })).toBeDefined();
    });

    expect(screen.getByText(/10000000 stroops/)).toBeDefined();
    expect(screen.getByText("Timeline")).toBeDefined();
    expect(screen.getByText("Created", { selector: ".portal-timeline-label" })).toBeDefined();
    expect(screen.getByText("Advance 1 claimed")).toBeDefined();
    expect(screen.getByText("Remainder funded")).toBeDefined();
    expect(screen.getByText("Settled", { selector: ".portal-timeline-label" })).toBeDefined();
  });

  it("shows loading state", () => {
    const neverResolves = () => new Promise<CommitmentView>(() => {});

    render(
      <CommitmentPortal
        contractId="CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        fetchCommitment={neverResolves}
      />,
    );

    expect(screen.getByText("Loading commitment…")).toBeDefined();
  });

  it("shows error when fetch fails", async () => {
    const fetchCommitment = async () => {
      throw new Error("network down");
    };

    render(
      <CommitmentPortal
        contractId="CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        fetchCommitment={fetchCommitment}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Commitment not found")).toBeDefined();
    });
    expect(screen.getByText("network down")).toBeDefined();
  });

  it("shows explorer links for addresses", async () => {
    const fetchCommitment = async () => mockView;

    render(
      <CommitmentPortal
        contractId="CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        fetchCommitment={fetchCommitment}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Settled", { selector: ".portal-status" })).toBeDefined();
    });

    const links = screen.getAllByRole("link");
    const explorerLinks = links.filter(
      (l) => l.getAttribute("href")?.includes("stellar.expert"),
    );
    expect(explorerLinks.length).toBeGreaterThanOrEqual(2);
  });

  it("renders disputed status timeline", async () => {
    const disputed: CommitmentView = {
      ...mockView,
      status: "Disputed",
      advance1_claimed: false,
      advance2_claimed: false,
      remainder_funded: false,
    };
    const fetchCommitment = async () => disputed;

    render(
      <CommitmentPortal
        contractId="CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        fetchCommitment={fetchCommitment}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Disputed", { selector: ".portal-timeline-label" })).toBeDefined();
    });
  });
});
