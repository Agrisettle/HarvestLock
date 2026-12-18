import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IDBFactory } from "fake-indexeddb";
import App from "./App";
import type { CommitmentDetail, CommitmentSummary } from "./api";
import * as wallet from "./wallet";
import { enqueueClaim, listQueuedClaims } from "./offlineQueue";

// wallet.ts talks to the real Freighter browser extension, which doesn't
// exist in this test environment (and can't be meaningfully faked the
// way fetch can — there's no real signer to fake signing with). Mocked
// at the module boundary; what these tests verify is App.tsx's own
// build -> sign -> submit -> refresh wiring, not Freighter itself, which
// hasn't been verified against a real installed extension in this
// session — see coop-pwa/README.md.
vi.mock("./wallet", () => ({
  connectWallet: vi.fn(),
  signTransactionXdr: vi.fn(),
}));

/**
 * Component-level tests, fetch mocked at the network boundary. This is a
 * different kind of test than api/'s "no mocks" testnet suite -- there,
 * mocking the chain would mean never verifying the real SDK usage, which
 * is the whole point of that suite. Here, the real API integration is
 * already verified (this session's browser checks); what these tests
 * verify is App.tsx's own logic -- does it render the right thing given
 * a response, does an error surface as a banner instead of a crash --
 * which doesn't need a live network call to check.
 */

const summary: CommitmentSummary = {
  id: "row-1",
  contract_id: "CDJGUBCZIDNNWXW2I5PQ6AIOTRR34ISWIZCUK2QDF5XURZANDAVJLMQY",
  buyer_address: "GBUYER",
  cooperative_address: "GCOOP",
  warehouse_address: "GWH",
  token_address: "CTOKEN",
  total_amount: "1000000000",
  advance1_bps: 1500,
  advance2_bps: 2000,
  claim_window_secs: "3600",
  status: "Locked",
  created_at: "2026-09-01T06:49:56.733Z",
  updated_at: "2026-09-01T06:50:23.319Z",
};

const detail: CommitmentDetail = {
  status: "Locked",
  buyer: "GBUYER",
  cooperative: "GCOOP",
  warehouse_operator: "GWH",
  token: "CTOKEN",
  total_amount: "1000000000",
  advance1_bps: 1500,
  advance2_bps: 2000,
  claim_window_secs: "3600",
  remainder_window_secs: "604800",
  created_at: "1788245397",
  delivery_deadline: "1798245397",
  advance1_deadline: "0",
  advance1_claimed: false,
  advance1_expired: false,
  advance2_deadline: "0",
  advance2_claimed: false,
  advance2_expired: false,
  remainder_deadline: "0",
  remainder_funded: false,
  contracted_quantity: 1000,
  grade_price_bps: [10_000],
  delivered_quantity: 0,
  grade_index: 0,
  settlement_bps: 0,
  fx_resolved: false,
  fx_adjusted_total: "0",
  fx_shortfall_amount: "0",
  fx_shortfall_funded: false,
  fx_shortfall_deadline: "0",
  dispute_pre_status: "Draft",
  dispute_deadline: "0",
};

function jsonResponse(body: unknown, ok = true) {
  return {
    ok,
    status: ok ? 200 : 500,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response;
}

// Mirrors api/src/server.ts's "let the contract error propagate"
// convention for a commitment with no recorded allocation ledger yet --
// AllocationLedgerSection's getAllocationLedger (api.ts) recognizes this
// exact shape and turns it into `null`, not a thrown error.
function allocationNotSetResponse() {
  return jsonResponse(
    {
      statusCode: 500,
      error: "Internal Server Error",
      message: "contract simulation failed for get_allocation: HostError: Error(Contract, #23)",
    },
    false,
  );
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(wallet.connectWallet).mockReset();
  vi.mocked(wallet.signTransactionXdr).mockReset();
  // App reads the offline queue from IndexedDB on mount -- a fresh
  // in-memory instance per test, same reasoning offlineQueue.test.ts's
  // own beforeEach documents, so a claim queued in one test can't leak
  // into the next.
  indexedDB = new IDBFactory();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("App", () => {
  it("loads and renders the cached commitment list on mount", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([summary]));
    render(<App />);

    expect(await screen.findByTitle(summary.contract_id)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("/commitments"));
  });

  it("requests the next commitment page and appends its rows", async () => {
    const firstPage = Array.from({ length: 20 }, (_, index) => ({
      ...summary,
      id: `row-${index + 1}`,
      contract_id: `CONTRACT-${index + 1}`,
    }));
    const nextPage = [{ ...summary, id: "row-21", contract_id: "CONTRACT-21" }];
    fetchMock.mockResolvedValueOnce(jsonResponse(firstPage));
    fetchMock.mockResolvedValueOnce(jsonResponse(nextPage));
    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByTitle("CONTRACT-1")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Load more" }));

    expect(await screen.findByTitle("CONTRACT-21")).toBeInTheDocument();
    expect(screen.getByTitle("CONTRACT-1")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith(expect.stringMatching(/\/commitments\?limit=20&offset=20$/));
    expect(screen.queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("shows loading and empty states while the commitments list is being fetched", async () => {
    let resolveList!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise<Response>((resolve) => { resolveList = resolve; }));
    render(<App />);

    expect(screen.getByRole("status")).toHaveTextContent("Loading known commitments");
    expect(screen.getByText("Look up a contract ID or select a known commitment to view its details.")).toBeInTheDocument();

    resolveList(jsonResponse([]));
    expect(await screen.findByText(/No commitments cached yet/)).toBeInTheDocument();
  });

  it("shows an error banner, not a crash, when the list fetch fails", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: "db down" }, false));
    render(<App />);

    expect(await screen.findByText(/db down/)).toBeInTheDocument();
    // Only the human message: no request path, status code or raw JSON body.
    expect(screen.queryByText(/->|statusCode|"error"/)).not.toBeInTheDocument();
  });

  it("loads and renders detail when a cached row is clicked", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([summary])); // initial list
    fetchMock.mockResolvedValueOnce(jsonResponse(detail)); // detail on click
    const user = userEvent.setup();
    render(<App />);

    const row = await screen.findByTitle(summary.contract_id);
    await user.click(row);

    expect(await screen.findByText("15.00%")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenLastCalledWith(
      expect.stringContaining(`/commitments/${summary.contract_id}`),
    );
  });

  it("looks up a typed-in contract ID via the form, not just cached rows", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([])); // empty initial list
    fetchMock.mockResolvedValueOnce(jsonResponse(detail)); // typed lookup
    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const input = screen.getByLabelText("Contract ID");
    await user.type(input, "CDJGUBCZIDNNWXW2I5PQ6AIOTRR34ISWIZCUK2QDF5XURZANDAVJLMQY");
    await user.click(screen.getByRole("button", { name: "Look up" }));

    expect(await screen.findByText("15.00%")).toBeInTheDocument();
  });

  it("names the commitment when a detail lookup fails before reaching the API", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]));
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const user = userEvent.setup();
    render(<App />);

    await user.type(screen.getByLabelText("Contract ID"), "CUNKNOWN");
    await user.click(screen.getByRole("button", { name: "Look up" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/Unable to load commitment CUNKNOWN/);
  });

  it("shows a live loading state while a commitment lookup is pending", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]));
    fetchMock.mockReturnValueOnce(new Promise<Response>(() => {}));
    const user = userEvent.setup();
    render(<App />);

    await user.type(screen.getByLabelText("Contract ID"), "CUNKNOWN");
    await user.click(screen.getByRole("button", { name: "Look up" }));

    expect(await screen.findByRole("status")).toHaveTextContent("Reading commitment CUNKNOWN from chain");
  });

  it("connects a wallet and shows its truncated address instead of the connect button", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]));
    vi.mocked(wallet.connectWallet).mockResolvedValueOnce(detail.cooperative);
    const user = userEvent.setup();
    render(<App />);

    await screen.findByRole("button", { name: "Connect wallet" });
    await user.click(screen.getByRole("button", { name: "Connect wallet" }));

    expect(await screen.findByText("GCOO…COOP")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect wallet" })).not.toBeInTheDocument();
  });

  it("shows a wallet error banner, not a crash, if connecting fails", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]));
    vi.mocked(wallet.connectWallet).mockRejectedValueOnce(new Error("User declined access"));
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Connect wallet" }));

    expect(await screen.findByText("User declined access")).toBeInTheDocument();
  });

  it("claims an open tranche: build -> sign -> submit -> refresh, end to end through the app", async () => {
    const openDetail: CommitmentDetail = { ...detail, advance1_deadline: String(Math.floor(Date.now() / 1000) + 3600) };
    const claimedDetail: CommitmentDetail = { ...openDetail, advance1_claimed: true };

    fetchMock.mockResolvedValueOnce(jsonResponse([summary])); // initial list
    fetchMock.mockResolvedValueOnce(jsonResponse(openDetail)); // click row -> detail
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null })); // CancelSection's background poll (Locked is cancellable)
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null })); // ReassignBuyerSection's background poll (Locked is reassignable)
    fetchMock.mockResolvedValueOnce(allocationNotSetResponse()); // AllocationLedgerSection's background read -- unconditional, unlike the two polls above
    fetchMock.mockResolvedValueOnce(jsonResponse({ transparencyRung: 1, coopMarginBps: 0, rung2CoopConsented: false, rung2BuyerConsented: false, rung2Active: false, totalMembers: 0, membersWithRoutes: 0, membersMissingRoutes: 0 })); // Rung2ConsentSection's background read
    fetchMock.mockResolvedValueOnce(jsonResponse({ xdr: "UNSIGNED_XDR" })); // buildTx
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "SUCCESS", hash: "abc" })); // submitTx
    fetchMock.mockResolvedValueOnce(jsonResponse(claimedDetail)); // post-claim refresh
    // No second CancelSection/ReassignBuyerSection poll expected: their
    // refresh()es are memoized on [contractId, cancellable]/[contractId,
    // reassignable], and this claim doesn't change either.

    vi.mocked(wallet.connectWallet).mockResolvedValueOnce(detail.cooperative);
    vi.mocked(wallet.signTransactionXdr).mockResolvedValueOnce("SIGNED_XDR");

    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Connect wallet" }));
    await user.click(await screen.findByTitle(summary.contract_id));
    await user.click(await screen.findByRole("button", { name: "Claim" }));

    expect(await screen.findByText("claimed")).toBeInTheDocument();
    expect(wallet.signTransactionXdr).toHaveBeenCalledWith("UNSIGNED_XDR", detail.cooperative);

    const buildCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/tx/claim_advance_1"));
    expect(buildCall).toBeDefined();
    const submitCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/transactions/submit"));
    expect(submitCall?.[1]?.body).toContain("SIGNED_XDR");
  });

  it("claims tranche 2 through the same build -> sign -> submit -> refresh path", async () => {
    const openDetail: CommitmentDetail = { ...detail, advance2_deadline: String(Math.floor(Date.now() / 1000) + 3600) };
    const claimedDetail: CommitmentDetail = { ...openDetail, advance2_claimed: true };

    fetchMock.mockResolvedValueOnce(jsonResponse([summary]));
    fetchMock.mockResolvedValueOnce(jsonResponse(openDetail));
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null })); // CancelSection poll
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null })); // ReassignBuyerSection poll
    fetchMock.mockResolvedValueOnce(allocationNotSetResponse());
    fetchMock.mockResolvedValueOnce(jsonResponse({ transparencyRung: 1, coopMarginBps: 0, rung2CoopConsented: false, rung2BuyerConsented: false, rung2Active: false, totalMembers: 0, membersWithRoutes: 0, membersMissingRoutes: 0 }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ xdr: "UNSIGNED_XDR_2" }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "SUCCESS", hash: "abc" }));
    fetchMock.mockResolvedValueOnce(jsonResponse(claimedDetail));

    vi.mocked(wallet.connectWallet).mockResolvedValueOnce(detail.cooperative);
    vi.mocked(wallet.signTransactionXdr).mockResolvedValueOnce("SIGNED_XDR_2");

    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Connect wallet" }));
    await user.click(await screen.findByTitle(summary.contract_id));
    const claimButtons = await screen.findAllByRole("button", { name: "Claim" });
    expect(claimButtons).toHaveLength(1);
    await user.click(claimButtons[0]);

    expect((await screen.findAllByText("claimed")).length).toBeGreaterThan(0);
    expect(wallet.signTransactionXdr).toHaveBeenCalledWith("UNSIGNED_XDR_2", detail.cooperative);
    const buildCall = fetchMock.mock.calls.find(([url]) => String(url).includes("/tx/claim_advance_2"));
    expect(buildCall).toBeDefined();
  });

  it("follows a 202 PENDING submit to SUCCESS before refreshing the UI", async () => {
    const openDetail: CommitmentDetail = { ...detail, advance1_deadline: String(Math.floor(Date.now() / 1000) + 3600) };
    const claimedDetail: CommitmentDetail = { ...openDetail, advance1_claimed: true };

    fetchMock.mockResolvedValueOnce(jsonResponse([summary]));
    fetchMock.mockResolvedValueOnce(jsonResponse(openDetail));
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null }));
    fetchMock.mockResolvedValueOnce(allocationNotSetResponse());
    fetchMock.mockResolvedValueOnce(jsonResponse({ transparencyRung: 1, coopMarginBps: 0, rung2CoopConsented: false, rung2BuyerConsented: false, rung2Active: false, totalMembers: 0, membersWithRoutes: 0, membersMissingRoutes: 0 }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ xdr: "UNSIGNED_XDR" }));
    fetchMock.mockResolvedValueOnce({ ok: true, status: 202, json: () => Promise.resolve({ status: "PENDING", hash: "hash123" }) } as Response);
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "PENDING", hash: "hash123" }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "SUCCESS", hash: "hash123" }));
    fetchMock.mockResolvedValueOnce(jsonResponse(claimedDetail));

    vi.mocked(wallet.connectWallet).mockResolvedValueOnce(detail.cooperative);
    vi.mocked(wallet.signTransactionXdr).mockResolvedValueOnce("SIGNED_XDR");

    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Connect wallet" }));
    await user.click(await screen.findByTitle(summary.contract_id));
    await user.click(await screen.findByRole("button", { name: "Claim" }));

    // The real 1.5 s poll interval is deliberately used here, so allow for
    // it rather than asserting inside findByText's 1 s default.
    expect(await screen.findByText("claimed", undefined, { timeout: 5000 })).toBeInTheDocument();
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    const pollIndex = urls.findIndex((url) => url.includes("/transactions/hash123"));
    expect(pollIndex).toBeGreaterThan(-1);
    // The chain read that produced "claimed" must come after the hash poll,
    // not straight off the optimistic 202 answer.
    expect(urls.findIndex((url, i) => i > pollIndex && url.includes("/commitments/"))).toBeGreaterThan(pollIndex);
  });

  it("does not write a late claim refresh over a different commitment selected while Freighter was open", async () => {
    const openDetail: CommitmentDetail = { ...detail, advance1_deadline: String(Math.floor(Date.now() / 1000) + 3600) };
    const claimedDetail: CommitmentDetail = { ...openDetail, advance1_claimed: true };
    const secondSummary: CommitmentSummary = {
      ...summary,
      id: "row-2",
      contract_id: "CSECONDCONTRACT",
      buyer_address: "GBUYER2",
    };
    const secondDetail: CommitmentDetail = { ...detail, buyer: "GBUYER2" };

    let firstDetailReads = 0;
    fetchMock.mockImplementation((url: string | URL) => {
      const u = String(url);
      if (u.includes("/commitments?")) return Promise.resolve(jsonResponse([summary, secondSummary]));
      if (u.includes("/tx/cancel/propose") || u.includes("/tx/reassign-buyer/propose")) {
        return Promise.resolve(jsonResponse({ proposal: null }));
      }
      if (u.includes("/allocation")) return Promise.resolve(allocationNotSetResponse());
      if (u.includes("/rung-settings")) return Promise.resolve(jsonResponse({ transparencyRung: 1, coopMarginBps: 0, rung2CoopConsented: false, rung2BuyerConsented: false, rung2Active: false, totalMembers: 0, membersWithRoutes: 0, membersMissingRoutes: 0 }));
      if (u.includes("/tx/claim_advance_1")) return Promise.resolve(jsonResponse({ xdr: "UNSIGNED_XDR" }));
      if (u.includes("/transactions/submit")) return Promise.resolve(jsonResponse({ status: "SUCCESS", hash: "abc" }));
      if (u.includes(summary.contract_id)) {
        firstDetailReads += 1;
        return Promise.resolve(jsonResponse(firstDetailReads === 1 ? openDetail : claimedDetail));
      }
      if (u.includes(secondSummary.contract_id)) return Promise.resolve(jsonResponse(secondDetail));
      throw new Error(`unexpected fetch: ${u}`);
    });

    let finishSigning: (xdr: string) => void = () => {};
    vi.mocked(wallet.connectWallet).mockResolvedValueOnce(detail.cooperative);
    vi.mocked(wallet.signTransactionXdr).mockImplementationOnce(
      () => new Promise<string>((resolve) => { finishSigning = resolve; }),
    );

    const user = userEvent.setup();
    const { container } = render(<App />);
    await user.click(await screen.findByRole("button", { name: "Connect wallet" }));
    await user.click(await screen.findByTitle(summary.contract_id));
    await user.click(await screen.findByRole("button", { name: "Claim" }));
    await waitFor(() => expect(wallet.signTransactionXdr).toHaveBeenCalled());

    // The user switches rows while the signing popup is still open.
    await user.click(await screen.findByTitle(secondSummary.contract_id));
    finishSigning("SIGNED_XDR");

    await waitFor(() =>
      expect(container.querySelector(".party-grid [title='GBUYER2']")).toBeInTheDocument(),
    );
    expect(container.querySelector(".party-grid [title='GBUYER']")).not.toBeInTheDocument();
  });

  it("does not queue an already-submitted claim when the post-submit refresh fails", async () => {
    const openDetail: CommitmentDetail = { ...detail, advance1_deadline: String(Math.floor(Date.now() / 1000) + 3600) };

    fetchMock.mockResolvedValueOnce(jsonResponse([summary]));
    fetchMock.mockResolvedValueOnce(jsonResponse(openDetail));
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null }));
    fetchMock.mockResolvedValueOnce(allocationNotSetResponse());
    fetchMock.mockResolvedValueOnce(jsonResponse({ transparencyRung: 1, coopMarginBps: 0, rung2CoopConsented: false, rung2BuyerConsented: false, rung2Active: false, totalMembers: 0, membersWithRoutes: 0, membersMissingRoutes: 0 }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ xdr: "UNSIGNED_XDR" }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "SUCCESS", hash: "abc" }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ statusCode: 500, error: "Internal Server Error", message: "rpc unavailable" }, false),
    );

    vi.mocked(wallet.connectWallet).mockResolvedValueOnce(detail.cooperative);
    vi.mocked(wallet.signTransactionXdr).mockResolvedValueOnce("SIGNED_XDR");

    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Connect wallet" }));
    await user.click(await screen.findByTitle(summary.contract_id));
    await user.click(await screen.findByRole("button", { name: "Claim" }));

    expect(await screen.findByText(/Unable to load commitment/)).toBeInTheDocument();
    expect(screen.queryByText(/couldn't reach the network/)).not.toBeInTheDocument();
    expect(await listQueuedClaims()).toEqual([]);
  });

  it("shows a claim error banner, not a crash, if signing is rejected", async () => {
    const openDetail: CommitmentDetail = { ...detail, advance1_deadline: String(Math.floor(Date.now() / 1000) + 3600) };

    fetchMock.mockResolvedValueOnce(jsonResponse([summary]));
    fetchMock.mockResolvedValueOnce(jsonResponse(openDetail));
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null })); // CancelSection's background poll (Locked is cancellable)
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null })); // ReassignBuyerSection's background poll (Locked is reassignable)
    fetchMock.mockResolvedValueOnce(allocationNotSetResponse()); // AllocationLedgerSection's background read -- unconditional, unlike the two polls above
    fetchMock.mockResolvedValueOnce(jsonResponse({ transparencyRung: 1, coopMarginBps: 0, rung2CoopConsented: false, rung2BuyerConsented: false, rung2Active: false, totalMembers: 0, membersWithRoutes: 0, membersMissingRoutes: 0 })); // Rung2ConsentSection's background read
    fetchMock.mockResolvedValueOnce(jsonResponse({ xdr: "UNSIGNED_XDR" }));

    vi.mocked(wallet.connectWallet).mockResolvedValueOnce(detail.cooperative);
    vi.mocked(wallet.signTransactionXdr).mockRejectedValueOnce(new Error("User declined to sign"));

    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Connect wallet" }));
    await user.click(await screen.findByTitle(summary.contract_id));
    await user.click(await screen.findByRole("button", { name: "Claim" }));

    expect(await screen.findByText("User declined to sign")).toBeInTheDocument();
  });

  it("shows no offline-queue banner when nothing is queued", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]));
    render(<App />);
    await screen.findByText("Known commitments");
    expect(screen.queryByText(/couldn't reach the network/)).not.toBeInTheDocument();
  });

  it(
    "queues a claim when the build request can't reach the network, then retries it successfully once the app is back online",
    async () => {
      const openDetail: CommitmentDetail = { ...detail, advance1_deadline: String(Math.floor(Date.now() / 1000) + 3600) };
      const claimedDetail: CommitmentDetail = { ...openDetail, advance1_claimed: true };

      fetchMock.mockResolvedValueOnce(jsonResponse([summary])); // initial list
      fetchMock.mockResolvedValueOnce(jsonResponse(openDetail)); // click row -> detail
      fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null })); // CancelSection poll
      fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null })); // ReassignBuyerSection poll
      fetchMock.mockResolvedValueOnce(allocationNotSetResponse()); // AllocationLedgerSection's background read -- unconditional, unlike the two polls above
      fetchMock.mockResolvedValueOnce(jsonResponse({ transparencyRung: 1, coopMarginBps: 0, rung2CoopConsented: false, rung2BuyerConsented: false, rung2Active: false, totalMembers: 0, membersWithRoutes: 0, membersMissingRoutes: 0 })); // Rung2ConsentSection's background read
      // buildTx never even reaches the network -- the exact failure mode
      // isOfflineError exists to detect, not a rejection the server sent back.
      // (buildTx retries a transport failure, so all three attempts fail.)
      fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

      vi.mocked(wallet.connectWallet).mockResolvedValueOnce(detail.cooperative);

      const user = userEvent.setup();
      render(<App />);

      await user.click(await screen.findByRole("button", { name: "Connect wallet" }));
      await user.click(await screen.findByTitle(summary.contract_id));
      await user.click(await screen.findByRole("button", { name: "Claim" }));

      // Backoff (500ms + 1s) runs before the failure is final, so wait past findBy's 1s default.
      expect(await screen.findByText(/1 claim couldn't reach the network/, undefined, { timeout: 4000 })).toBeInTheDocument();
      expect(screen.getAllByText(/Advance 1/).length).toBeGreaterThan(0);
      // Never got far enough to even ask Freighter to sign anything.
      expect(wallet.signTransactionXdr).not.toHaveBeenCalled();

      // Retry: this time the network's there -- fresh build -> sign ->
      // submit -> refresh, exactly the same shape as a first attempt,
      // not a replay of the failed one (there was nothing to replay --
      // it never got a signature or an XDR the first time).
      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(jsonResponse({ xdr: "UNSIGNED_XDR" })); // buildTx
      fetchMock.mockResolvedValueOnce(jsonResponse({ status: "SUCCESS", hash: "abc" })); // submitTx
      fetchMock.mockResolvedValueOnce(jsonResponse(claimedDetail)); // post-claim refresh
      vi.mocked(wallet.signTransactionXdr).mockResolvedValueOnce("SIGNED_XDR");

      await user.click(await screen.findByRole("button", { name: "Retry" }));

      await waitFor(() => expect(screen.queryByText(/couldn't reach the network/)).not.toBeInTheDocument());
      expect(wallet.signTransactionXdr).toHaveBeenCalledWith("UNSIGNED_XDR", detail.cooperative);
      expect(await screen.findByText("claimed")).toBeInTheDocument();
    },
    15_000,
  );

  it("shows a failed retry's error in the banner even with no commitment selected, and keeps the item", async () => {
    await enqueueClaim("CQUEUED1", 1);
    fetchMock.mockResolvedValueOnce(jsonResponse([])); // initial list
    vi.mocked(wallet.connectWallet).mockResolvedValueOnce(detail.cooperative);
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Connect wallet" }));
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ statusCode: 400, error: "Bad Request", message: "claim window has closed" }, false),
    ); // buildTx rejected by the API
    await user.click(await screen.findByRole("button", { name: "Retry" }));

    expect(await screen.findByText("claim window has closed")).toBeInTheDocument();
    // Still queued, so the cooperative can retry again or dismiss it.
    expect(screen.getByText(/1 claim couldn't reach the network/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByText(/couldn't reach the network/)).not.toBeInTheDocument());
  });

  it("does not queue a non-network TypeError: it surfaces as an error instead", async () => {
    const openDetail: CommitmentDetail = { ...detail, advance1_deadline: String(Math.floor(Date.now() / 1000) + 3600) };
    fetchMock.mockResolvedValueOnce(jsonResponse([summary])); // initial list
    fetchMock.mockResolvedValueOnce(jsonResponse(openDetail)); // click row -> detail
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null })); // CancelSection poll
    fetchMock.mockResolvedValueOnce(jsonResponse({ proposal: null })); // ReassignBuyerSection poll
    fetchMock.mockResolvedValueOnce(allocationNotSetResponse());
    fetchMock.mockResolvedValueOnce(jsonResponse({ transparencyRung: 1, coopMarginBps: 0, rung2CoopConsented: false, rung2BuyerConsented: false, rung2Active: false, totalMembers: 0, membersWithRoutes: 0, membersMissingRoutes: 0 }));
    // A programming error in the chain: fetch answered, then reading the body threw a TypeError.
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: () => {
        throw new TypeError("Cannot read properties of undefined (reading 'xdr')");
      },
    } as unknown as Response);
    vi.mocked(wallet.connectWallet).mockResolvedValueOnce(detail.cooperative);
    const user = userEvent.setup();
    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Connect wallet" }));
    await user.click(await screen.findByTitle(summary.contract_id));
    await user.click(await screen.findByRole("button", { name: "Claim" }));

    expect(await screen.findByText(/Cannot read properties of undefined/)).toBeInTheDocument();
    expect(screen.queryByText(/couldn't reach the network/)).not.toBeInTheDocument();
    expect(await listQueuedClaims()).toEqual([]);
  });
});
