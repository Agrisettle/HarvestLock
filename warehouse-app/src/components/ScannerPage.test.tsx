import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ScannerPage } from "./ScannerPage";

describe("ScannerPage (#536)", () => {
  it("opens a lot from a pasted ticket URL or lot ID", async () => {
    const user = userEvent.setup();
    const onOpenLot = vi.fn();
    render(<ScannerPage onOpenLot={onOpenLot} />);
    await user.type(screen.getByLabelText("Lot ID or ticket URL"), "https://x.example/#/lot/LOT-123");
    await user.click(screen.getByRole("button", { name: "Open lot" }));
    expect(onOpenLot).toHaveBeenCalledWith("LOT-123");
  });

  it("explains when no camera API is available", async () => {
    const user = userEvent.setup();
    render(<ScannerPage onOpenLot={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Start camera" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/no camera/i);
  });
});
