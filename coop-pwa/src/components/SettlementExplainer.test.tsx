import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { SettlementExplainer } from "./SettlementExplainer";
import { I18nProvider } from "../i18n";
import type { CommitmentDetail } from "../api";

const settledCommitment: CommitmentDetail = {
  status: "Settled",
  buyer: "GBUYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  cooperative: "GCOOPXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  warehouse_operator: "GWHXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  token: "CTOKENXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  total_amount: "10000000000",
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
  remainder_funded: true,
  contracted_quantity: 1000,
  grade_price_bps: [10_000],
  delivered_quantity: 1000,
  grade_index: 0,
  settlement_bps: 10_000,
  fx_resolved: false,
  fx_adjusted_total: "0",
  fx_shortfall_amount: "0",
  fx_shortfall_funded: false,
  fx_shortfall_deadline: "0",
  dispute_pre_status: "Draft",
  dispute_deadline: "0",
};

describe("SettlementExplainer (coop-pwa #604)", () => {
  it("renders translated waterfall labels via I18nProvider", () => {
    render(
      <I18nProvider
        initialLocale="yo"
        catalogs={{
          yo: {
            "explainer.heading": "Àlàyé Ìsanwó",
            "explainer.contractValue": "Iye àdéhùn àkọ́kọ́",
          },
        }}
      >
        <SettlementExplainer
          commitment={settledCommitment}
          contractId="CXXX"
          initialRungSettings={null}
          initialAllocationMembers={null}
        />
      </I18nProvider>,
    );

    expect(screen.getByRole("heading", { name: "Àlàyé Ìsanwó" })).toBeInTheDocument();
    expect(screen.getByText("Iye àdéhùn àkọ́kọ́")).toBeInTheDocument();
  });
});
