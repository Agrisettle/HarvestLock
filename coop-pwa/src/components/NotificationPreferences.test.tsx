import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { NotificationPreferences } from "./NotificationPreferences";

describe("NotificationPreferences (#549)", () => {
  it("renders channel, language, and quiet hours controls and saves updated values", () => {
    const onSave = vi.fn();
    render(<NotificationPreferences onSave={onSave} />);

    fireEvent.change(screen.getByLabelText("Channel"), { target: { value: "whatsapp" } });
    fireEvent.change(screen.getByLabelText("Language"), { target: { value: "yo" } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(screen.getByLabelText("Quiet start hour"), { target: { value: "21" } });
    fireEvent.change(screen.getByLabelText("Quiet end hour"), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: "Save preferences" }));

    expect(onSave).toHaveBeenCalledWith({
      channel: "whatsapp",
      locale: "yo",
      quietHoursEnabled: true,
      quietStartHour: 21,
      quietEndHour: 7,
    });
  });
});
