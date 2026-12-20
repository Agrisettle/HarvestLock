import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EvidenceTimeline, describeItem } from "./EvidenceTimeline";
import type { CommitmentDetail } from "../api";
import type { Timeline, TimelineItem } from "../evidence";
import * as wallet from "../wallet";
import { expectNoA11yViolations } from "../a11y";

vi.mock("../wallet", () => ({ signMessage: vi.fn() }));

const BUYER = "GBUYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const COOP = "GCOOPXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const WH = "GWHXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const commitment = { status: "Disputed", buyer: BUYER, cooperative: COOP, warehouse_operator: WH } as CommitmentDetail;
const NOTE_ID = "11111111-1111-1111-1111-111111111111";

function evidence(over: Partial<TimelineItem> & { detail?: Record<string, unknown> } = {}): TimelineItem {
  return {
    id: NOTE_ID,
    at: "2026-01-03T10:00:00.000Z",
    source: "evidence",
    type: "note",
    actor: BUYER,
    ...over,
    detail: { note: "Bags at the gate were wet.", contentSha256: "a".repeat(64), supersedes: null, supersededBy: null, ...over.detail },
  };
}

function json(body: unknown, status = 200): Response {
  return { ok: status < 400, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) } as Response;
}

let timeline: Timeline;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  timeline = { disputed: true, disputeDeadline: "1", viewer: { address: BUYER, role: "buyer" }, items: [] };
  fetchMock = vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "POST" ? json({ id: "new" }, 201) : json(timeline)));
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(wallet.signMessage).mockReset().mockResolvedValue("SIGNATURE");
});

afterEach(() => vi.unstubAllGlobals());

const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");

async function open(address = BUYER) {
  const view = render(<EvidenceTimeline commitment={commitment} contractId="CXXX" walletAddress={address} />);
  await userEvent.click(screen.getByRole("button", { name: "Sign and open the timeline" }));
  return view;
}

describe("EvidenceTimeline (issue #579)", () => {
  it("asks for a read signature first, then shows every source in order", async () => {
    timeline.items = [
      { id: "c1", at: "2026-01-02T09:00:00.000Z", source: "chain", type: "delivery_confirmed", actor: null, detail: { occurrence: 1 } },
      {
        id: "r1",
        at: "2026-01-02T10:00:00.000Z",
        source: "intake",
        type: "lot_regraded",
        actor: WH,
        detail: { lotId: "lot-7", previousGrade: "A", newGrade: "B", reason: "moisture over 13%" },
      },
      evidence(),
    ];
    const { container } = await open();
    expect(wallet.signMessage).toHaveBeenCalledWith(expect.stringMatching(/^HarvestLock:dispute-timeline:CXXX:\d{13}$/), BUYER);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.headers).toMatchObject({ "x-address": BUYER, "x-signature": "SIGNATURE" });

    const items = within(await screen.findByRole("list", { name: "Dispute timeline" })).getAllByRole("listitem");
    expect(items.map((li) => li.querySelector("strong")?.textContent)).toEqual(["Delivery confirmed", "Lot regraded", "Note"]);
    expect(items[1]).toHaveTextContent("Lot lot-7: grade A → B (moisture over 13%)");
    expect(items[1]).toHaveTextContent("warehouse operator");
    expect(items[2]).toHaveTextContent("buyer (you)");
    await expectNoA11yViolations(container);
  });

  it("reuses the read signature for ten minutes instead of asking again", async () => {
    await open();
    await userEvent.click(await screen.findByRole("button", { name: "Refresh timeline" }));
    expect(wallet.signMessage).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("signs and submits a reading, then reloads", async () => {
    await open(WH);
    await userEvent.click(await screen.findByLabelText("Reading"));
    await userEvent.type(screen.getByLabelText("What was measured"), "moisture");
    await userEvent.type(screen.getByLabelText("Value"), "14.2");
    await userEvent.type(screen.getByLabelText("Unit (optional)"), "%");
    await userEvent.click(screen.getByRole("button", { name: "Sign and submit" }));
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0]![1].body)).toMatchObject({ submitterPublicKey: WH, kind: "reading", label: "moisture", value: "14.2", unit: "%", note: null });
    expect(wallet.signMessage).toHaveBeenLastCalledWith(expect.stringContaining("kind: reading\nsha256: "), WH);
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBe(3));
  });

  it("blocks a reading whose value isn't a number", async () => {
    await open();
    await userEvent.click(await screen.findByLabelText("Reading"));
    await userEvent.type(screen.getByLabelText("What was measured"), "moisture");
    await userEvent.type(screen.getByLabelText("Value"), "wet");
    expect(screen.getByLabelText("Value")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Sign and submit" })).toBeDisabled();
  });

  it("corrects your own entry by superseding it", async () => {
    timeline.items = [evidence()];
    await open();
    await userEvent.click(await screen.findByRole("button", { name: "Correct this entry" }));
    expect(screen.getByText(/The original stays on the timeline/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("What happened"), "Correction: only the top row was wet.");
    await userEvent.click(screen.getByRole("button", { name: "Sign and submit" }));
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0]![1].body)).toMatchObject({ kind: "note", supersedes: NOTE_ID });
    expect(wallet.signMessage).toHaveBeenLastCalledWith(expect.stringContaining(`supersedes: ${NOTE_ID}`), BUYER);
  });

  it("marks superseded entries and offers no correction of them, or of other parties' entries", async () => {
    timeline.items = [
      evidence({ detail: { supersededBy: "22222222-2222-2222-2222-222222222222" } }),
      evidence({ id: "33333333-3333-3333-3333-333333333333", actor: COOP }),
    ];
    await open();
    expect(await screen.findByText(/superseded by a later entry/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Correct this entry" })).not.toBeInTheDocument();
  });

  it("downloads a file with the read signature", async () => {
    timeline.items = [evidence({ type: "file", detail: { note: null, file: { name: "dry-store.jpg", sizeBytes: 2048 } } })];
    const blob = new Blob(["x"]);
    fetchMock.mockImplementation(async (url: string) =>
      String(url).endsWith("/file") ? ({ ok: true, status: 200, blob: () => Promise.resolve(blob) } as Response) : json(timeline),
    );
    const createObjectURL = vi.fn(() => "blob:1");
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
    await open();
    expect(await screen.findByText(/dry-store.jpg \(2 KB\)/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Download file" }));
    await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledWith(blob));
    expect(String(fetchMock.mock.calls[1]![0])).toBe(`http://localhost:3000/commitments/CXXX/evidence/${NOTE_ID}/file`);
  });

  it("shows a declined signature as an error", async () => {
    vi.mocked(wallet.signMessage).mockRejectedValueOnce(new Error("User declined"));
    await open();
    expect(await screen.findByRole("alert")).toHaveTextContent("User declined");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("hides the form once the dispute is over", async () => {
    timeline.disputed = false;
    await open();
    await screen.findByText("Nothing on record yet.");
    expect(screen.queryByRole("button", { name: "Sign and submit" })).not.toBeInTheDocument();
  });
});

describe("describeItem", () => {
  it("summarises readings, files and bookings", () => {
    expect(describeItem(evidence({ type: "reading", detail: { note: "probe 3", reading: { label: "moisture", value: "14.2", unit: "%" } } }))).toBe(
      "moisture: 14.2 % (probe 3)",
    );
    expect(
      describeItem({ id: "b", at: "", source: "intake", type: "delivery_slot_booked", actor: COOP, detail: { quantityKg: 1000, day: "2026-01-02", slotTime: "08:00", warehouseId: "wh-1" } }),
    ).toBe("1000 kg on 2026-01-02 at 08:00, wh-1");
    expect(describeItem({ id: "c", at: "", source: "chain", type: "settlement_complete", actor: null, detail: {} })).toBeNull();
  });
});
