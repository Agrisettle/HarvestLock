import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SeasonContextSection, SEASON_CHOICE_PREFIX } from "./SeasonContextSection";
import { FORECAST_CACHE_PREFIX } from "../forecast";
import type { CommitmentDetail } from "../api";
import { expectNoA11yViolations } from "../a11y";

const CONTRACT_ID = "CDJGUBCZIDNNWXW2I5PQ6AIOTRR34ISWIZCUK2QDF5XURZANDAVJLMQY";
const julyDeadline = String(Date.parse("2027-07-15T12:00:00Z") / 1000);
const octoberDeadline = String(Date.parse("2027-10-15T12:00:00Z") / 1000);

const base = {
  status: "Draft",
  delivery_deadline: julyDeadline,
} as CommitmentDetail;

const forecastBody = {
  daily: { time: ["2027-07-01", "2027-07-02", "2027-07-03"], precipitation_sum: [0, 12.4, 30.1] },
};

function ok(json: unknown): Response {
  return { ok: true, status: 200, json: () => Promise.resolve(json) } as Response;
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok(forecastBody)));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function choose(zone: string, crop?: string) {
  const user = userEvent.setup();
  await user.selectOptions(screen.getByLabelText("Growing zone"), zone);
  if (crop) await user.selectOptions(screen.getByLabelText("Crop"), crop);
}

describe("SeasonContextSection (issue #578)", () => {
  it("asks for a zone and crop, and reads nothing until a zone is chosen", () => {
    render(<SeasonContextSection commitment={base} contractId={CONTRACT_ID} />);
    expect(screen.getByText(/Commitments don't record a crop or a location/)).toBeInTheDocument();
    expect(screen.getByLabelText("Crop")).toBeDisabled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shows the crop calendar and warns when the deadline is in the lean period", async () => {
    const { container } = render(<SeasonContextSection commitment={base} contractId={CONTRACT_ID} />);
    await choose("north", "maize");

    expect(screen.getByText("Typical Maize calendar in the North: plant May–Jun, harvest Sept–Oct.")).toBeInTheDocument();
    expect(screen.getByText(/Heads up: the delivery deadline \(15 Jul 2027\) falls in Maize's typical lean period/)).toHaveTextContent(
      "before the Sept–Oct harvest",
    );
    expect(await screen.findByText("42.5 mm of rain expected over 3 days, with rain on 2 of them. Wettest day: 3 Jul (30.1 mm).")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("latitude=12"), expect.anything());
    await expectNoA11yViolations(container);
  });

  it("says the deadline is clear outside the lean period", async () => {
    render(<SeasonContextSection commitment={{ ...base, delivery_deadline: octoberDeadline }} contractId={CONTRACT_ID} />);
    await choose("north", "maize");
    expect(screen.getByText(/The delivery deadline \(15 Oct 2027\) is outside Maize's typical lean period/)).toBeInTheDocument();
    expect(screen.queryByText(/Heads up/)).not.toBeInTheDocument();
  });

  it("only offers the zone's crops, and drops a crop the new zone doesn't grow", async () => {
    render(<SeasonContextSection commitment={base} contractId={CONTRACT_ID} />);
    await choose("north", "millet");
    expect(screen.getByLabelText("Crop")).toHaveValue("millet");
    await choose("south");
    expect(screen.getByLabelText("Crop")).toHaveValue("");
    expect(screen.queryByRole("option", { name: "Millet" })).not.toBeInTheDocument();
  });

  it("remembers the choice per commitment on this device", async () => {
    const { unmount } = render(<SeasonContextSection commitment={base} contractId={CONTRACT_ID} />);
    await choose("middleBelt", "rice");
    expect(JSON.parse(localStorage.getItem(SEASON_CHOICE_PREFIX + CONTRACT_ID)!)).toEqual({ zone: "middleBelt", crop: "rice" });
    unmount();

    render(<SeasonContextSection commitment={base} contractId={CONTRACT_ID} />);
    expect(screen.getByLabelText("Growing zone")).toHaveValue("middleBelt");
    expect(screen.getByLabelText("Crop")).toHaveValue("rice");
  });

  it("ignores a saved choice that no longer matches the calendar", () => {
    localStorage.setItem(SEASON_CHOICE_PREFIX + CONTRACT_ID, JSON.stringify({ zone: "south", crop: "millet" }));
    render(<SeasonContextSection commitment={base} contractId={CONTRACT_ID} />);
    expect(screen.getByLabelText("Growing zone")).toHaveValue("south");
    expect(screen.getByLabelText("Crop")).toHaveValue("");
  });

  it("works offline from the last saved outlook and says how old it is", async () => {
    localStorage.setItem(
      `${FORECAST_CACHE_PREFIX}north`,
      JSON.stringify({
        zone: "north",
        fetchedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
        days: [
          { date: "2027-06-02", precipitationMm: 5 },
          { date: "2027-06-03", precipitationMm: 0 },
        ],
      }),
    );
    vi.mocked(fetch).mockRejectedValue(new TypeError("Failed to fetch"));
    render(<SeasonContextSection commitment={base} contractId={CONTRACT_ID} />);
    await choose("north", "maize");

    expect(await screen.findByText(/5 mm of rain expected over 2 days, with rain on 1 of them/)).toBeInTheDocument();
    expect(screen.getByText(/Offline: showing the outlook saved/)).toHaveTextContent("It is more than a day old.");
    // The calendar and warning don't need the network at all.
    expect(screen.getByText(/Heads up/)).toBeInTheDocument();
  });

  it("explains when there's no outlook at all offline", async () => {
    vi.mocked(fetch).mockRejectedValue(new TypeError("Failed to fetch"));
    render(<SeasonContextSection commitment={base} contractId={CONTRACT_ID} />);
    await choose("south", "cassava");
    expect(await screen.findByText(/No rainfall outlook available \(Failed to fetch\)/)).toBeInTheDocument();
    expect(screen.getByText(/Cassava is planted and harvested year-round in the South/)).toBeInTheDocument();
  });

  it("credits Open-Meteo as its licence requires", () => {
    render(<SeasonContextSection commitment={base} contractId={CONTRACT_ID} />);
    expect(screen.getByRole("link", { name: "Open-Meteo.com" })).toHaveAttribute("href", "https://open-meteo.com/");
  });
});
