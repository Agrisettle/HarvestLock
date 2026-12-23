import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ExposureDashboard, type ExposureItem } from "./ExposureDashboard";

const ITEMS: ExposureItem[] = [
  {
    contractId: "C1",
    status: "Funded",
    amount: 10000,
    crop: "Maize",
    region: "Kaduna",
    cooperative: "Zaria Co-op",
    expectedVolumeKg: 5000,
    deliveredVolumeKg: 2500,
    deadlineIso: "2026-12-28T00:00:00Z",
  },
  {
    contractId: "C2",
    status: "Disputed",
    amount: 5000,
    crop: "Soybean",
    region: "Benue",
    cooperative: "Makurdi Co-op",
    expectedVolumeKg: 2000,
    deliveredVolumeKg: 1000,
    deadlineIso: "2026-12-25T00:00:00Z",
  },
];

describe("ExposureDashboard (#554)", () => {
  it("renders summary totals, filters by crop, and exports CSV", () => {
    const onExportCsv = vi.fn();
    render(
      <ExposureDashboard
        items={ITEMS}
        onExportCsv={onExportCsv}
        now={new Date("2026-12-21T00:00:00Z")}
      />,
    );

    expect(screen.getAllByText("15,000").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("5,000").length).toBeGreaterThanOrEqual(1);

    fireEvent.change(screen.getByLabelText("Crop"), { target: { value: "Maize" } });
    expect(screen.getAllByText("10,000").length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect(onExportCsv).toHaveBeenCalledTimes(1);
    expect(onExportCsv.mock.calls[0]?.[0]).toContain("C1,Funded,10000,Maize");
  });
});
