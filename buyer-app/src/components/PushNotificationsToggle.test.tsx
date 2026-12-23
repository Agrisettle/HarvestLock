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
  vi.mocked(push.enablePushNotifications).mockResolvedValue({ endpoint: "https://push.example/sub/1" });
  vi.mocked(push.disablePushNotifications).mockResolvedValue({ endpoint: "https://push.example/sub/1" });
});

describe("PushNotificationsToggle (#624)", () => {
  it("renders nothing without a connected party", () => {
    const { container } = render(<PushNotificationsToggle party={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("enables notifications and then disables them again", async () => {
    const user = userEvent.setup();
    render(<PushNotificationsToggle party="GBUYER" />);

    const button = screen.getByRole("button", { name: "Enable notifications" });
    expect(button).toHaveAttribute("aria-pressed", "false");
    await user.click(button);
    await waitFor(() => expect(screen.getByRole("button", { name: "Disable notifications" })).toBeInTheDocument());
    expect(push.enablePushNotifications).toHaveBeenCalledWith("GBUYER");

    await user.click(screen.getByRole("button", { name: "Disable notifications" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Enable notifications" })).toBeInTheDocument());
    expect(push.disablePushNotifications).toHaveBeenCalledWith("GBUYER");
  });

  it("shows the error when subscription fails", async () => {
    vi.mocked(push.enablePushNotifications).mockRejectedValue(new Error("Notification permission was not granted."));
    const user = userEvent.setup();
    render(<PushNotificationsToggle party="GBUYER" />);

    await user.click(screen.getByRole("button", { name: "Enable notifications" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Notification permission was not granted.");
  });
});
