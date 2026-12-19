import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SystemStatus } from "./SystemStatus";

describe("SystemStatus", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("updates within a minute when an outage occurs", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          checks: {
            api: "ok",
            database: "ok",
            rpc: { status: "ok", providers: [] },
            sms: { status: "ok" },
          },
          incidents: [],
        }),
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({
          ok: false,
          checks: {
            api: "ok",
            database: "unavailable",
            rpc: { status: "ok", providers: [] },
            sms: { status: "ok" },
          },
          incidents: [
            {
              id: "db-unavailable",
              title: "Database connectivity issue",
              status: "investigating",
              updatedAt: "2026-12-19T00:00:00.000Z",
              message: "API cannot reach the primary PostgreSQL database.",
            },
          ],
        }),
      });

    vi.stubGlobal("fetch", fetchMock);

    render(<SystemStatus pollIntervalMs={30_000} />);

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId("overall-status").textContent).toBe("All Systems Operational");
    expect(screen.getByTestId("check-database").textContent).toBe("ok");

    // Advance 30 seconds (within 1 minute) to trigger the next poll
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });

    expect(screen.getByTestId("overall-status").textContent).toBe("Service Outage");
    expect(screen.getByTestId("check-database").textContent).toBe("unavailable");
    expect(screen.getByTestId("incidents-list").textContent).toContain(
      "Database connectivity issue",
    );
  });
});
