import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MediationThread, describeOffer } from "./MediationThread";
import type { CommitmentDetail, MediationEntry } from "../api";
import * as wallet from "../wallet";
import { expectNoA11yViolations } from "../a11y";

vi.mock("../wallet", () => ({ signMessage: vi.fn() }));

const BUYER = "GBUYERXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const COOP = "GCOOPXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const WH = "GWHXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";
const commitment = { status: "Disputed", buyer: BUYER, cooperative: COOP, warehouse_operator: WH } as CommitmentDetail;
const OFFER_ID = "11111111-1111-1111-1111-111111111111";

function entry(over: Partial<MediationEntry>): MediationEntry {
  return {
    id: OFFER_ID,
    kind: "offer",
    author: COOP,
    body: "Accept grade B at 92%",
    offerType: "split",
    cooperativeBps: 9_200,
    status: "open",
    acceptedBy: null,
    proposalId: null,
    offerId: null,
    createdAt: "2027-01-01T10:00:00.000Z",
    ...over,
  };
}

function json(body: unknown, status = 200): Response {
  return { ok: status < 400, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) } as Response;
}

let thread: MediationEntry[];
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  thread = [];
  fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    if (!init || init.method !== "POST") return json({ disputed: true, disputeDeadline: "1", entries: thread });
    return json({}, 201);
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(wallet.signMessage).mockReset().mockResolvedValue("SIGNATURE");
});

afterEach(() => vi.unstubAllGlobals());

const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");

describe("describeOffer", () => {
  it("spells out both shares of a split, and a resume", () => {
    expect(describeOffer({ offerType: "split", cooperativeBps: 9_200 })).toBe(
      "Split the remaining escrow: 92% to the cooperative, 8% back to the buyer",
    );
    expect(describeOffer({ offerType: "resume", cooperativeBps: null })).toBe("Resolve the dispute and carry on as before");
  });
});

describe("MediationThread (issue #582)", () => {
  it("shows offers with their terms, and lets the buyer accept the cooperative's split with a signature", async () => {
    thread = [entry({})];
    const onProposalStaged = vi.fn();
    const { container } = render(
      <MediationThread commitment={commitment} contractId="CXXX" walletAddress={BUYER} onProposalStaged={onProposalStaged} />,
    );
    const item = await screen.findByText(/92% to the cooperative, 8% back to the buyer/);
    expect(within(item.closest("li")!).getByText(/^cooperative/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Accept offer" }));
    await vi.waitFor(() => expect(onProposalStaged).toHaveBeenCalled());
    expect(wallet.signMessage).toHaveBeenCalledWith(expect.stringContaining(`action: accept\noffer_id: ${OFFER_ID}`), BUYER);
    const [url, init] = posts()[0]!;
    expect(url).toBe(`http://localhost:3000/commitments/CXXX/mediation/offers/${OFFER_ID}/accept`);
    expect(JSON.parse(init.body)).toMatchObject({ accepterPublicKey: BUYER, signature: "SIGNATURE" });
    await expectNoA11yViolations(container);
  });

  it("offers withdraw, not accept, on your own open offer", async () => {
    thread = [entry({})];
    render(<MediationThread commitment={commitment} contractId="CXXX" walletAddress={COOP} onProposalStaged={vi.fn()} />);
    expect(await screen.findByRole("button", { name: "Withdraw offer" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Accept offer" })).not.toBeInTheDocument();
  });

  it("doesn't offer the warehouse operator a split it can't sign", async () => {
    thread = [entry({}), entry({ id: "22222222-2222-2222-2222-222222222222", offerType: "resume", cooperativeBps: null, author: BUYER })];
    render(<MediationThread commitment={commitment} contractId="CXXX" walletAddress={WH} onProposalStaged={vi.fn()} />);
    expect(await screen.findAllByRole("button", { name: "Accept offer" })).toHaveLength(1);
  });

  it("renders closed offers and system events without actions", async () => {
    thread = [
      entry({ status: "accepted" }),
      entry({ id: "33333333-3333-3333-3333-333333333333", kind: "system", body: "offer_accepted", author: BUYER, offerType: null, cooperativeBps: null, status: null }),
    ];
    render(<MediationThread commitment={commitment} contractId="CXXX" walletAddress={BUYER} onProposalStaged={vi.fn()} />);
    expect(await screen.findByText("(accepted)")).toBeInTheDocument();
    expect(screen.getByText(/Offer accepted. The resolution is staged above/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Accept offer|Withdraw offer/ })).not.toBeInTheDocument();
  });

  it("signs and sends a message", async () => {
    render(<MediationThread commitment={commitment} contractId="CXXX" walletAddress={WH} onProposalStaged={vi.fn()} />);
    await userEvent.type(screen.getByLabelText("Message"), "Re-weighed: 980 bags");
    await userEvent.click(screen.getByRole("button", { name: "Sign and send" }));
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(wallet.signMessage).toHaveBeenCalledWith(expect.stringMatching(/action: message\ntext: Re-weighed: 980 bags$/), WH);
    expect(JSON.parse(posts()[0]![1].body)).toMatchObject({ authorPublicKey: WH, body: "Re-weighed: 980 bags" });
    await vi.waitFor(() => expect(screen.getByLabelText("Message")).toHaveValue(""));
  });

  it("makes a split offer from a percentage, as basis points", async () => {
    render(<MediationThread commitment={commitment} contractId="CXXX" walletAddress={COOP} onProposalStaged={vi.fn()} />);
    const pct = screen.getByLabelText("Cooperative's share (%)");
    await userEvent.clear(pct);
    await userEvent.type(pct, "92.5");
    expect(screen.getByText(/92.5% to the cooperative, 7.5% back to the buyer/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("What you're proposing, in words"), "Grade B at 92.5%");
    await userEvent.click(screen.getByRole("button", { name: "Sign and make offer" }));
    await vi.waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(posts()[0]![1].body)).toMatchObject({ offerType: "split", cooperativeBps: 9_250, body: "Grade B at 92.5%" });
    expect(wallet.signMessage).toHaveBeenCalledWith(expect.stringContaining("offer: split\ncooperative_bps: 9250"), COOP);
  });

  it("blocks an invalid share and shows the reason", async () => {
    render(<MediationThread commitment={commitment} contractId="CXXX" walletAddress={COOP} onProposalStaged={vi.fn()} />);
    const pct = screen.getByLabelText("Cooperative's share (%)");
    await userEvent.clear(pct);
    await userEvent.type(pct, "101");
    await userEvent.type(screen.getByLabelText("What you're proposing, in words"), "x");
    expect(pct).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Enter 0 to 100, at most two decimals.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sign and make offer" })).toBeDisabled();
  });

  it("shows a declined signature as an error and sends nothing", async () => {
    thread = [entry({})];
    vi.mocked(wallet.signMessage).mockRejectedValueOnce(new Error("User declined"));
    render(<MediationThread commitment={commitment} contractId="CXXX" walletAddress={BUYER} onProposalStaged={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Accept offer" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("User declined");
    expect(posts()).toHaveLength(0);
  });
});
