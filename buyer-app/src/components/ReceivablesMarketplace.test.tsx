import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ReceivablesMarketplace } from "./ReceivablesMarketplace";
import { expectNoA11yViolations } from "../a11y";

const LENDER = "G" + "L".repeat(55);

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("ReceivablesMarketplace component (#626)", () => {
  it("loads eligible listings and lender portfolio, submits an offer, and has zero a11y violations", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/receivables/listings") && (!init?.method || init.method === "GET")) {
        return {
          ok: true,
          json: async () => ({
            items: [
              {
                id: "list-1",
                contractId: "CRECEIVABLE01",
                cooperativeAddress: "G" + "C".repeat(55),
                buyerAddress: "G" + "B".repeat(55),
                totalAmount: "1000000000",
                maxAdvanceAmount: "500000000",
                status: "listed",
                assignedOfferId: null,
                assignmentTxHash: null,
                repaidAmount: "0",
                repaymentTxHash: null,
                offers: [],
              },
            ],
          }),
        };
      }
      if (url.includes("/portfolio")) {
        return {
          ok: true,
          json: async () => ({
            lenderAddress: LENDER,
            totalPrincipalDeployed: "500000000",
            totalExpectedRepayment: "520000000",
            totalRepaid: "520000000",
            openOffersCount: 0,
            assignedCount: 0,
            repaidCount: 1,
            positions: [],
          }),
        };
      }
      if (url.includes("/offers") && init?.method === "POST") {
        return {
          ok: true,
          json: async () => ({
            offer: {
              id: "offer-1",
              listingId: "list-1",
              contractId: "CRECEIVABLE01",
              lenderAddress: LENDER,
              advanceAmount: "500000000",
              discountRateBps: 400,
              repaymentAmount: "520000000",
              status: "open",
              createdAt: "2026-12-20T00:00:00.000Z",
            },
          }),
        };
      }
      return { ok: false, status: 404, text: async () => "not found" };
    });
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(
      <ReceivablesMarketplace lenderAddress={LENDER} apiBaseUrl="http://api.test" />,
    );

    await waitFor(() => {
      expect(screen.getByText("CRECEIVABLE01")).toBeInTheDocument();
    });
    expect(screen.getByTestId("portfolio-repaid")).toHaveTextContent("52.00");
    await expectNoA11yViolations(container);

    await user.click(screen.getByRole("button", { name: "Submit financing offer" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "http://api.test/receivables/listings/list-1/offers",
        expect.objectContaining({ method: "POST" }),
      );
    });
  });
});
