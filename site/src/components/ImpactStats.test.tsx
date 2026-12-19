import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { ImpactStats } from "./ImpactStats";
import { METHOD_URL, formatAmount, formatDuration } from "../impactFormat";

const testnetStats = {
  network: "testnet",
  generatedAt: "2027-01-01T06:00:00.000Z",
  commitments: { total: 4, active: 1, settled: 2, ended: 1, unreadable: 0 },
  volume: [
    {
      token: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      committed: "37000000000",
      settled: "20000000000",
      paidToCooperatives: "21500000000",
    },
  ],
  paymentsToMembers: null,
  payout: { medianSecs: 2 * 86400 + 3 * 3600, sampleSize: 2 },
};

function ok(body: unknown): Response {
  return { ok: true, status: 200, json: () => Promise.resolve(body) } as Response;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("formatters", () => {
  it("formats 7-decimal base units exactly, truncating to cents", () => {
    expect(formatAmount("37000000000")).toBe("3,700.00");
    expect(formatAmount("1999999")).toBe("0.19");
    expect(formatAmount("0")).toBe("0.00");
    expect(formatAmount("12345678901234567890123")).toBe("1,234,567,890,123,456.78");
    expect(formatAmount("junk")).toBe("junk");
  });

  it("formats durations at a readable granularity", () => {
    expect(formatDuration(2 * 86400 + 3 * 3600)).toBe("2 days 3 h");
    expect(formatDuration(86400)).toBe("1 day");
    expect(formatDuration(5 * 3600 + 600)).toBe("5 h 10 min");
    expect(formatDuration(720)).toBe("12 min");
  });
});

describe("ImpactStats (issue #577)", () => {
  it("renders nothing and fetches nothing when no API is configured", () => {
    vi.stubEnv("VITE_API_URL", "");
    vi.stubEnv("VITE_MAINNET_API_URL", "");
    const { container } = render(<ImpactStats />);
    expect(container).toBeEmptyDOMElement();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shows testnet figures, each linked to its method, and mainnet as not launched", async () => {
    vi.stubEnv("VITE_API_URL", "https://api.example");
    vi.stubEnv("VITE_MAINNET_API_URL", "");
    vi.mocked(fetch).mockResolvedValueOnce(ok(testnetStats));
    render(<ImpactStats />);

    expect(await screen.findByText("4 (1 active, 2 settled, 1 ended)")).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith("https://api.example/stats");
    expect(screen.getByText("Volume committed, token CDLZ…CYSC")).toBeInTheDocument();
    expect(screen.getByText("3,700.00")).toBeInTheDocument();
    expect(screen.getByText("2,150.00")).toBeInTheDocument();
    expect(screen.getByText("Not tracked yet")).toBeInTheDocument();
    expect(screen.getByText("2 days 3 h (2 payouts)")).toBeInTheDocument();
    expect(screen.getByText(/Updated 1 Jan 2027, 06:00 UTC/)).toBeInTheDocument();
    expect(screen.getByText("Not launched yet: no real money has moved.")).toBeInTheDocument();

    const methods = screen.getAllByRole("link", { name: /How this is counted/ });
    expect(methods.map((a) => a.getAttribute("href"))).toEqual([
      `${METHOD_URL}#commitments`,
      `${METHOD_URL}#volume-committed`,
      `${METHOD_URL}#paid-to-cooperatives`,
      `${METHOD_URL}#paid-to-members`,
      `${METHOD_URL}#median-time-to-payout`,
    ]);
    for (const a of methods) expect(a).toHaveAttribute("rel", "noreferrer noopener");
  });

  it("never files one network's figures under the other", async () => {
    vi.stubEnv("VITE_API_URL", "https://testnet.example");
    vi.stubEnv("VITE_MAINNET_API_URL", "https://mainnet.example");
    vi.mocked(fetch).mockImplementation(async () => ok(testnetStats));
    render(<ImpactStats />);

    expect(await screen.findByText("4 (1 active, 2 settled, 1 ended)")).toBeInTheDocument();
    expect(await screen.findByText("Figures are unavailable right now.")).toBeInTheDocument();
    expect(screen.getAllByText(/^4 \(/)).toHaveLength(1);
  });

  it("degrades quietly on a failed read or a malformed body", async () => {
    vi.stubEnv("VITE_API_URL", "https://api.example");
    vi.stubEnv("VITE_MAINNET_API_URL", "");
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { unmount } = render(<ImpactStats />);
    expect(await screen.findByText("Figures are unavailable right now.")).toBeInTheDocument();
    unmount();

    vi.mocked(fetch).mockResolvedValueOnce(ok({ hello: "world" }));
    render(<ImpactStats />);
    expect(await screen.findByText("Figures are unavailable right now.")).toBeInTheDocument();
  });

  it("says so when nothing has settled yet, and flags unreadable commitments", async () => {
    vi.stubEnv("VITE_API_URL", "https://api.example");
    vi.stubEnv("VITE_MAINNET_API_URL", "");
    vi.mocked(fetch).mockResolvedValueOnce(
      ok({
        ...testnetStats,
        volume: [],
        commitments: { total: 1, active: 0, settled: 0, ended: 0, unreadable: 1 },
        payout: { medianSecs: null, sampleSize: 0 },
      }),
    );
    render(<ImpactStats />);
    expect(await screen.findByText("No settled deliveries yet")).toBeInTheDocument();
    expect(screen.getByText("None yet")).toBeInTheDocument();
    expect(screen.getByText(/1 couldn't be read this time/)).toBeInTheDocument();
  });
});
