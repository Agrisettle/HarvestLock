import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nProvider } from "../i18n";
import { VoucherElectionSection } from "./VoucherElectionSection";

vi.mock("../api", () => ({
  getVoucherElection: vi.fn().mockResolvedValue({ election: null }),
  setVoucherElection: vi.fn().mockResolvedValue({}),
}));

describe("VoucherElectionSection", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rejects category splits that do not total 10000 bps", async () => {
    const user = userEvent.setup();
    render(
      <I18nProvider>
        <VoucherElectionSection contractId="CTEST" tranche={1} releasedAmount="10000000" />
      </I18nProvider>,
    );
    const seed = await screen.findByLabelText("Seed allocation (basis points)");
    await user.clear(seed);
    await user.type(seed, "4000");
    await user.click(screen.getByRole("button", { name: "Save election" }));
    expect(await screen.findByText("Category totals must equal 10000 bps")).toBeInTheDocument();
  });

  it("previews voucher and cash portions", async () => {
    render(
      <I18nProvider>
        <VoucherElectionSection contractId="CTEST" tranche={1} releasedAmount="10000000" />
      </I18nProvider>,
    );
    expect(await screen.findByText("Vouchers: 5000000; Cash: 5000000")).toBeInTheDocument();
  });
});
