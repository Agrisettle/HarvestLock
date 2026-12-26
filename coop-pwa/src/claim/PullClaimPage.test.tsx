import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PullClaimPage } from "./PullClaimPage";
import { normalizePhone, pullClaimErrorCode, isWellFormedProof } from "../../../packages/core/src/pullClaim";

const h = "a".repeat(64);
const proof = { amount: "125000000", index: 3, proof: [h, h], root: h };
const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

async function reachReview(fetchMock: ReturnType<typeof vi.fn>) {
  vi.stubGlobal("fetch", fetchMock);
  render(<PullClaimPage token={"b".repeat(48)} apiBaseUrl="http://api" />);
  await userEvent.type(screen.getByLabelText(/phone number/i), "+2348012345678");
  await userEvent.click(screen.getByRole("button", { name: /send code/i }));
  await userEvent.type(await screen.findByLabelText(/code from sms/i), "123456");
  await userEvent.click(screen.getByRole("button", { name: /verify/i }));
  return screen.findByTestId("claim-amount");
}

describe("PullClaimPage", () => {
  it("verifies by phone, shows the amount and submits a sponsored claim", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(ok({ session: "s1" }))
      .mockResolvedValueOnce(ok({ proof }))
      .mockResolvedValueOnce(ok({ txHash: "TX123" }));
    expect(await reachReview(fetchMock)).toHaveTextContent("12.50");
    await userEvent.type(screen.getByLabelText(/wallet address/i), "G" + "A".repeat(55));
    await userEvent.click(screen.getByRole("button", { name: /claim now/i }));
    expect(await screen.findByText("TX123")).toBeInTheDocument();
    const [url, init] = fetchMock.mock.calls[3]!;
    expect(url).toContain("/submit");
    expect((init as RequestInit).headers).toMatchObject({ authorization: "Bearer s1" });
  });

  it("rejects a double claim with a clear message", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({}))
      .mockResolvedValueOnce(ok({ session: "s1" }))
      .mockResolvedValueOnce(ok({ proof }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "already_claimed" }), { status: 409 }));
    await reachReview(fetchMock);
    await userEvent.click(screen.getByLabelText(/payout agent/i));
    await userEvent.click(screen.getByRole("button", { name: /claim now/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/already claimed.*twice/i);
  });

  it("does not call the API for a bad phone number", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<PullClaimPage token="t" apiBaseUrl="http://api" />);
    await userEvent.type(screen.getByLabelText(/phone number/i), "12");
    await userEvent.click(screen.getByRole("button", { name: /send code/i }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("pull claim helpers", () => {
  it("normalises phones, checks proofs and maps errors", () => {
    expect(normalizePhone("+234 801-234 5678")).toBe("+2348012345678");
    expect(normalizePhone("abc")).toBeNull();
    expect(isWellFormedProof(proof)).toBe(true);
    expect(isWellFormedProof({ ...proof, proof: ["zz"] })).toBe(false);
    expect(pullClaimErrorCode(409)).toBe("already_claimed");
    expect(pullClaimErrorCode(401)).toBe("verification_failed");
    expect(pullClaimErrorCode(500)).toBe("unknown");
  });
});
