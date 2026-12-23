import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MediationThread } from "./MediationThread";
import type { CommitmentDetail, MediationEntry } from "../api";
import * as wallet from "../wallet";
import { I18nProvider } from "../i18n";
import { expectNoA11yViolations } from "../a11y";

vi.mock("../wallet", () => ({ signMessage: vi.fn() }));

const BUYER = "GBUYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const COOP = "GCOOPXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const WH = "GWHXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const commitment = { status: "Disputed", buyer: BUYER, cooperative: COOP, warehouse_operator: WH } as CommitmentDetail;
const OFFER_ID = "11111111-1111-1111-1111-111111111111";

const offer: MediationEntry = {
  id: OFFER_ID,
  kind: "offer",
  author: BUYER,
  body: "Accept grade B at 92%",
  offerType: "split",
  cooperativeBps: 9_200,
  status: "open",
  acceptedBy: null,
  proposalId: null,
  offerId: null,
  createdAt: "2027-01-01T10:00:00.000Z",
};

function json(body: unknown, status = 200): Response {
  return { ok: status < 400, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) } as Response;
}

let thread: MediationEntry[];
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  thread = [];
  fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === "POST" ? json({}, 201) : json({ disputed: true, disputeDeadline: "1", entries: thread }),
  );
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(wallet.signMessage).mockReset().mockResolvedValue("SIGNATURE");
});

afterEach(() => vi.unstubAllGlobals());

const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");

describe("MediationThread, coop-pwa (issue #582)", () => {
  it("lets the cooperative accept the buyer's split offer with a signature", async () => {
    thread = [offer];
    const onProposalStaged = vi.fn();
    const { container } = render(
      <MediationThread commitment={commitment} contractId="CXXX" walletAddress={COOP} onProposalStaged={onProposalStaged} />,
    );
    expect(await screen.findByText(/92% to the cooperative, 8% back to the buyer/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    await vi.waitFor(() => expect(onProposalStaged).toHaveBeenCalled());
    expect(wallet.signMessage).toHaveBeenCalledWith(expect.stringContaining(`action: accept\noffer_id: ${OFFER_ID}`), COOP);
    expect(String(posts()[0]![0])).toMatch(new RegExp(`/mediation/offers/${OFFER_ID}/accept$`));
    await expectNoA11yViolations(container);
  });

  it("translates system events and offer terms through the catalog", async () => {
    thread = [
      { ...offer, status: "accepted" },
      { ...offer, id: "22222222-2222-2222-2222-222222222222", kind: "system", body: "offer_accepted", offerType: null, cooperativeBps: null, status: null },
    ];
    render(
      <I18nProvider
        initialLocale="yo"
        catalogs={{
          yo: {
            "mediation.system.offer_accepted": "YO: offer accepted",
            "mediation.offer.split": "YO: {coop} / {buyer}",
            "mediation.status.accepted": "(YO accepted)",
          },
        }}
      >
        <MediationThread commitment={commitment} contractId="CXXX" walletAddress={WH} onProposalStaged={vi.fn()} />
      </I18nProvider>,
    );
    expect(await screen.findByText("YO: offer accepted")).toBeInTheDocument();
    expect(screen.getByText(/YO: 92% \/ 8%/)).toBeInTheDocument();
    expect(screen.getByText("(YO accepted)")).toBeInTheDocument();
    // #562: a key with no override still shows the real Yorùbá translation
    // that yo.json now ships, not an English fallback.
    expect(screen.getByRole("heading", { name: "Ìjápọ̀pọ̀" })).toBeInTheDocument();
  });

  it("makes a resume offer", async () => {
    render(<MediationThread commitment={commitment} contractId="CXXX" walletAddress={WH} onProposalStaged={vi.fn()} />);
    await userEvent.click(screen.getByLabelText("Resolve and carry on as before"));
    expect(screen.queryByLabelText("Cooperative's share (%)")).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("What you're proposing, in words"), "Re-weigh and carry on");
    await userEvent.click(screen.getByRole("button", { name: "Sign and make offer" }));
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    const body = JSON.parse(posts()[0]![1].body);
    expect(body).toMatchObject({ authorPublicKey: WH, offerType: "resume", body: "Re-weigh and carry on" });
    expect(body).not.toHaveProperty("cooperativeBps");
  });

  it("doesn't offer the warehouse operator a split it can't sign", async () => {
    thread = [offer];
    render(<MediationThread commitment={commitment} contractId="CXXX" walletAddress={WH} onProposalStaged={vi.fn()} />);
    await screen.findByText(/92% to the cooperative/);
    expect(screen.queryByRole("button", { name: "Accept offer" })).not.toBeInTheDocument();
  });
});
