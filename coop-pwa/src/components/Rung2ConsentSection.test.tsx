import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Rung2ConsentSection } from "./Rung2ConsentSection";
import { I18nProvider } from "../i18n";
import type { CommitmentDetail } from "../api";

const baseCommitment: CommitmentDetail = {
  status: "Draft",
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
    status: ok ? 200 : 400,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

describe("Rung2ConsentSection (coop-pwa #602)", () => {
  it("blocks enabling Rung 2 when any member lacks a payout route", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        contractId: "CXXX",
        transparencyRung: 1,
        coopMarginBps: 0,
        rung2CoopConsented: false,
        rung2BuyerConsented: false,
        rung2Active: false,
        totalMembers: 3,
        membersWithRoutes: 2,
        membersMissingRoutes: 1,
      }),
    );

    render(
      <I18nProvider initialLocale="en">
        <Rung2ConsentSection
          commitment={baseCommitment}
          contractId="CXXX"
          walletAddress={baseCommitment.cooperative}
        />
      </I18nProvider>,
    );

    expect(await screen.findByText(/Blocked: 1 member\(s\) lack a payout route/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Enable Rung 2/i })).toBeDisabled();
  });

  it("allows cooperative to enable Rung 2 and sign consent when all members have payout routes", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        contractId: "CXXX",
        transparencyRung: 1,
        coopMarginBps: 0,
        rung2CoopConsented: false,
        rung2BuyerConsented: false,
        rung2Active: false,
        totalMembers: 2,
        membersWithRoutes: 2,
        membersMissingRoutes: 0,
      }),
    );
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        contractId: "CXXX",
        transparencyRung: 2,
        coopMarginBps: 0,
        rung2CoopConsented: true,
        rung2BuyerConsented: false,
        rung2Active: false,
        totalMembers: 2,
        membersWithRoutes: 2,
        membersMissingRoutes: 0,
      }),
    );

    const user = userEvent.setup();
    render(
      <I18nProvider initialLocale="en">
        <Rung2ConsentSection
          commitment={baseCommitment}
          contractId="CXXX"
          walletAddress={baseCommitment.cooperative}
        />
      </I18nProvider>,
    );

    const btn = await screen.findByRole("button", { name: /Enable Rung 2 & sign consent/i });
    expect(btn).toBeEnabled();
    await user.click(btn);

    await waitFor(() =>
      expect(screen.getByText(/waiting for buyer acceptance/i)).toBeInTheDocument(),
    );
  });
});
