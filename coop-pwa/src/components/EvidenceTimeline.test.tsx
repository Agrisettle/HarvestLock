import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EvidenceTimeline } from "./EvidenceTimeline";
import type { CommitmentDetail } from "../api";
import type { Timeline, TimelineItem } from "../evidence";
import * as wallet from "../wallet";
import { I18nProvider } from "../i18n";
import { expectNoA11yViolations } from "../a11y";

vi.mock("../wallet", () => ({ signMessage: vi.fn() }));

const BUYER = "GBUYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const COOP = "GCOOPXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const WH = "GWHXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const commitment = { status: "Disputed", buyer: BUYER, cooperative: COOP, warehouse_operator: WH } as CommitmentDetail;
const ENTRY_ID = "11111111-1111-1111-1111-111111111111";

const reading: TimelineItem = {
  id: ENTRY_ID,
  at: "2026-01-03T10:00:00.000Z",
  source: "evidence",
  type: "reading",
  actor: COOP,
  detail: { note: null, reading: { label: "moisture", value: "12.1", unit: "%" }, contentSha256: "a".repeat(64), supersedes: null, supersededBy: null },
};

function json(body: unknown, status = 200): Response {
  return { ok: status < 400, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) } as Response;
}

let timeline: Timeline;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  timeline = { disputed: true, disputeDeadline: "1", viewer: { address: COOP, role: "cooperative" }, items: [] };
  fetchMock = vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "POST" ? json({ id: "new" }, 201) : json(timeline)));
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(wallet.signMessage).mockReset().mockResolvedValue("SIGNATURE");
});

afterEach(() => vi.unstubAllGlobals());

const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");

describe("EvidenceTimeline, coop-pwa (issue #579)", () => {
  it("opens with a read signature and lets the cooperative correct its own reading", async () => {
    timeline.items = [
      { id: "c1", at: "2026-01-02T09:00:00.000Z", source: "chain", type: "dispute_flagged", actor: null, detail: { occurrence: 1 } },
      reading,
    ];
    const { container } = render(<EvidenceTimeline commitment={commitment} contractId="CXXX" walletAddress={COOP} />);
    await userEvent.click(screen.getByRole("button", { name: "Sign and open the timeline" }));
    const items = within(await screen.findByRole("list", { name: "Dispute timeline" })).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Dispute flagged");
    expect(items[1]).toHaveTextContent("moisture: 12.1 %");
    expect(items[1]).toHaveTextContent("cooperative (you)");
    await expectNoA11yViolations(container);

    await userEvent.click(screen.getByRole("button", { name: "Correct this entry" }));
    await userEvent.clear(screen.getByLabelText("What was measured"));
    await userEvent.type(screen.getByLabelText("What was measured"), "moisture");
    await userEvent.type(screen.getByLabelText("Value"), "13.4");
    await userEvent.click(screen.getByRole("button", { name: "Sign and submit" }));
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0]![1].body)).toMatchObject({ kind: "reading", value: "13.4", supersedes: ENTRY_ID, submitterPublicKey: COOP });
  });

  it("translates through the catalog, with a per-key override winning over the shipped translation", async () => {
    timeline.items = [{ ...reading, detail: { ...reading.detail, supersededBy: "22222222-2222-2222-2222-222222222222" } }];
    render(
      <I18nProvider
        initialLocale="ha"
        catalogs={{ ha: { "evidence.event.reading": "HA: reading", "evidence.superseded": "HA: superseded", "evidence.source.evidence": "HA: evidence" } }}
      >
        <EvidenceTimeline commitment={commitment} contractId="CXXX" walletAddress={BUYER} />
      </I18nProvider>,
    );
    // #562: ha.json ships a full translation; an override for one key must
    // still win over it, and keys with no override still show the real
    // Hausa translation (not an English fallback, now that there is none).
    await userEvent.click(screen.getByRole("button", { name: "Sanya hannu kuma buɗe tsarin lokaci" }));
    const list = await screen.findByRole("list", { name: "Tsarin lokacin takaddama" });
    expect(within(list).getByText("HA: reading")).toBeInTheDocument();
    expect(within(list).getByText(/HA: superseded/)).toBeInTheDocument();
    expect(within(list).getByText(/HA: evidence/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Tsarin lokacin takaddama" })).toBeInTheDocument();
  });

  it("submits a note", async () => {
    render(<EvidenceTimeline commitment={commitment} contractId="CXXX" walletAddress={COOP} />);
    await userEvent.click(screen.getByRole("button", { name: "Sign and open the timeline" }));
    await userEvent.type(await screen.findByLabelText("What happened"), "Our store was dry when the lot left.");
    await userEvent.click(screen.getByRole("button", { name: "Sign and submit" }));
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(wallet.signMessage).toHaveBeenLastCalledWith(expect.stringContaining("kind: note\nsha256: "), COOP);
  });
});
