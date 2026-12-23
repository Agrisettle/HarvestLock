import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PushNotificationsToggle } from "./PushNotificationsToggle";
import * as push from "../push";

vi.mock("../push", () => ({
  enablePushNotifications: vi.fn(),
  disablePushNotifications: vi.fn(),
  pushSupported: () => true,
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(push.enablePushNotifications).mockResolvedValue({ endpoint: "https://push.example/op/1" });
  vi.mocked(push.disablePushNotifications).mockResolvedValue({ endpoint: "https://push.example/op/1" });
});

describe("operator PushNotificationsToggle (#624)", () => {
  it("renders nothing without a connected party", () => {
    const { container } = render(<PushNotificationsToggle party={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("toggles subscription on and off", async () => {
    const user = userEvent.setup();
    render(<PushNotificationsToggle party="GOP" />);

    await user.click(screen.getByRole("button", { name: "Enable notifications" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Disable notifications" })).toBeInTheDocument());
    expect(push.enablePushNotifications).toHaveBeenCalledWith("GOP");

    await user.click(screen.getByRole("button", { name: "Disable notifications" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Enable notifications" })).toBeInTheDocument());
    expect(push.disablePushNotifications).toHaveBeenCalledWith("GOP");
  });
});
