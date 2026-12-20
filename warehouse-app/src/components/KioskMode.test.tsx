import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KioskMode } from "./KioskMode";

describe("KioskMode", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("unlocks with a valid operator PIN and auto-locks after inactivity", async () => {
    render(
      <KioskMode
        operators={[{ id: "op-1", name: "Alice", pin: "1234" }]}
        inactivityTimeoutMs={10_000}
      >
        <div>Kiosk Workspace</div>
      </KioskMode>,
    );

    expect(screen.getByTestId("kiosk-lock-screen")).toBeTruthy();

    fireEvent.click(screen.getByText("1"));
    fireEvent.click(screen.getByText("2"));
    fireEvent.click(screen.getByText("3"));
    fireEvent.click(screen.getByText("4"));
    fireEvent.click(screen.getByText("Unlock"));

    expect(screen.getByTestId("kiosk-active")).toBeTruthy();
    expect(screen.getByTestId("kiosk-operator-name").textContent).toContain("Alice");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });

    expect(screen.getByTestId("kiosk-lock-screen")).toBeTruthy();
  });

  it("rejects an invalid operator PIN", () => {
    render(
      <KioskMode operators={[{ id: "op-1", name: "Alice", pin: "1234" }]} />,
    );

    fireEvent.click(screen.getByText("9"));
    fireEvent.click(screen.getByText("9"));
    fireEvent.click(screen.getByText("9"));
    fireEvent.click(screen.getByText("9"));
    fireEvent.click(screen.getByText("Unlock"));

    expect(screen.getByTestId("kiosk-pin-error").textContent).toBe("Invalid operator PIN");
    expect(screen.getByTestId("kiosk-lock-screen")).toBeTruthy();
  });
});
