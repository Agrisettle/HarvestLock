import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FeatureFlagsAdmin } from "./FeatureFlagsAdmin";
import { createFeatureFlagClient, type AdminFeatureFlag } from "../featureFlags";
import { expectNoA11yViolations } from "../a11y";

describe("Frontend Feature Flag SDK & Admin UI (#625)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("fails closed to false on unknown flags and network errors in createFeatureFlagClient", async () => {
    const okFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        orgId: "coop-alpha",
        flags: {
          rungs: { flagKey: "rungs", enabled: true, reason: "org_override", moneyMoving: true },
          yield: { flagKey: "yield", enabled: false, reason: "default", moneyMoving: true },
        },
      }),
    });

    const sdk = createFeatureFlagClient({
      apiBaseUrl: "http://api.test",
      fetchImpl: okFetch as unknown as typeof fetch,
    });
    await sdk.loadFlags("coop-alpha");
    expect(sdk.isEnabled("rungs")).toBe(true);
    expect(sdk.isEnabled("yield")).toBe(false);
    expect(sdk.isEnabled("unregistered_flag")).toBe(false);

    const failingFetch = vi.fn().mockRejectedValue(new Error("offline"));
    const offlineSdk = createFeatureFlagClient({
      apiBaseUrl: "http://api.test",
      fetchImpl: failingFetch as unknown as typeof fetch,
    });
    await offlineSdk.loadFlags("coop-alpha");
    expect(offlineSdk.isEnabled("rungs")).toBe(false);
  });

  it("renders money-moving flags with default-off badges and manages per-org overrides cleanly", async () => {
    const user = userEvent.setup();
    const state: AdminFeatureFlag[] = [
      {
        flagKey: "sdp_payouts",
        description: "Stellar Disbursement Platform member payouts",
        moneyMoving: true,
        defaultEnabled: false,
        rolloutPct: 0,
        updatedBy: null,
        updatedAt: "2026-12-20T00:00:00.000Z",
        orgOverrides: {},
      },
    ];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/admin/feature-flags") && (!init?.method || init.method === "GET")) {
          return { ok: true, json: async () => ({ items: state }) };
        }
        if (url.includes("/orgs/coop-pilot") && init?.method === "PUT") {
          state[0] = { ...state[0], orgOverrides: { ...state[0].orgOverrides, "coop-pilot": true } };
          return { ok: true, json: async () => ({ override: { enabled: true } }) };
        }
        if (url.includes("/orgs/coop-pilot") && init?.method === "DELETE") {
          state[0] = { ...state[0], orgOverrides: {} };
          return { ok: true, json: async () => ({ deleted: true }) };
        }
        return { ok: false, status: 404, text: async () => "not found" };
      }),
    );

    const { container } = render(
      <FeatureFlagsAdmin adminToken="secret-token" apiBaseUrl="http://api.test" />,
    );

    await waitFor(() => {
      expect(screen.getByText("sdp_payouts")).toBeInTheDocument();
    });
    expect(screen.getByText(/Money-moving · Default OFF/i)).toBeInTheDocument();
    await expectNoA11yViolations(container);

    await user.type(screen.getByLabelText(/Target organisation ID for sdp_payouts/i), "coop-pilot");
    await user.click(screen.getByRole("button", { name: "Enable for org" }));

    await waitFor(() => {
      expect(screen.getByText(/coop-pilot:/i)).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Remove coop-pilot" }));
    await waitFor(() => {
      expect(screen.queryByText(/coop-pilot:/i)).not.toBeInTheDocument();
    });
  });
});
