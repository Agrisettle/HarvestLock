import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PayoutBoard } from "./PayoutBoard";
import type { PayoutRow } from "../api";
import * as wallet from "../wallet";
import { expectNoA11yViolations } from "../a11y";

vi.mock("../wallet", () => ({ signMessage: vi.fn() }));

const row = (status: PayoutRow["status"], extra: Partial<PayoutRow> = {}): PayoutRow => ({
  id: `p-${status}`,
  tranche: "advance1",
  amount: "10000000",
  status,
  phone: "•••• 0009",
  needsPhoneCorrection: false,
  escalated: false,
  updatedAt: "2026-12-19T10:00:00.000Z",
  ...extra,
});

let payouts: PayoutRow[];
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  payouts = [];
  fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    const body = init?.method === "POST" ? { ok: true } : { payouts };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) } as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(wallet.signMessage).mockReset().mockResolvedValue("sig");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function load(user = userEvent.setup()) {
  const view = render(<PayoutBoard contractId="C1" walletAddress="GCOOP" />);
  await user.click(screen.getByRole("button", { name: "Load payouts" }));
  await screen.findByText(/Last synced/);
  return { ...view, user };
}

describe("PayoutBoard", () => {
  it.each<[PayoutRow["status"], string, string[]]>([
    ["pending", "Sending", ["Correct number", "Mark paid in cash"]],
    ["paid", "Paid", []],
    ["failed", "Failed", ["Correct number", "Resend invite", "Mark paid in cash"]],
    ["unclaimed", "Not yet claimed", ["Correct number", "Resend invite", "Mark paid in cash"]],
    ["reissued", "Sent again", ["Correct number", "Resend invite", "Mark paid in cash"]],
    ["returned", "Returned to cooperative", []],
    ["paid_cash", "Paid in cash", []],
  ])("shows a %s payout as %s with its actions, and passes axe", async (status, label, actions) => {
    payouts = [row(status)];
    const { container } = await load();
    expect(screen.getByRole("cell", { name: label })).toBeInTheDocument();
    const buttons = screen.getAllByRole("button").map((b) => b.textContent);
    expect(buttons.slice(1)).toEqual(actions);
    await expectNoA11yViolations(container);
  });

  it("answers whether everyone has been paid and flags the ones to chase", async () => {
    payouts = [row("paid"), row("failed", { escalated: true, needsPhoneCorrection: true })];
    await load();
    expect(screen.getByText("1 of 2 payments still open.")).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "Failed · escalated · check the number" })).toBeInTheDocument();
  });

  it("records a cash payment with its reason, signing only once", async () => {
    payouts = [row("unclaimed")];
    vi.spyOn(window, "prompt").mockReturnValue("paid at the depot");
    const { user } = await load();
    await user.click(screen.getByRole("button", { name: "Mark paid in cash" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toContain("/payouts/p-unclaimed/cash");
    expect(JSON.parse(init.body as string)).toEqual({ reason: "paid at the depot" });
    expect(init.headers).toMatchObject({ "x-signature": "sig" });
    expect(wallet.signMessage).toHaveBeenCalledTimes(1);
  });

  it("asks the cooperative to approve a settlement batch before release", async () => {
    payouts = [row("pending", { batchId: "batch-1", batchStatus: "pending_approval" })];
    const { user } = await load();
    expect(screen.getByText("Settlement payouts wait for your approval.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Approve settlement payouts" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toContain("/commitments/C1/payout-batches/batch-1/approve");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({ "x-signature": "sig" });
  });

  it("shows the last sync when offline and disables every action", async () => {
    payouts = [row("failed")];
    const first = await load();
    first.unmount();

    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    render(<PayoutBoard contractId="C1" walletAddress="GCOOP" />);
    await act(async () => {});
    expect(screen.getByRole("status")).toHaveTextContent("Offline");
    expect(screen.getByRole("cell", { name: "Failed" })).toBeInTheDocument();
    for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled();
  });
});
