import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ClaimPage, contractIdFromLocation } from "./ClaimPage";
import { claimT, type ClaimLocale } from "./claimI18n";
import {
  isValidPhoneNumber,
  isValidStellarPublicKey,
  verifyMerkleProofStructure,
  type PullClaimProof,
} from "./pullClaim";
import { expectNoA11yViolations } from "../a11y";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const WALLET = "G" + "A".repeat(55);

function makeProof(overrides: Partial<PullClaimProof> = {}): PullClaimProof {
  return {
    claimId: "claim-99",
    contractId: "CCONTRACT123",
    memberIndex: 4,
    amount: "25000",
    tranche: "remainder",
    merkleRoot: HASH_A,
    leafHash: HASH_B,
    proof: [HASH_C],
    claimed: false,
    feeSponsored: true,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Pull-based member self-service claim page (#627)", () => {
  it("validates E.164 phone numbers, Stellar public keys, and Merkle proof structure", () => {
    expect(isValidPhoneNumber("+234 801 234 5678")).toBe(true);
    expect(isValidPhoneNumber("123")).toBe(false);
    expect(isValidStellarPublicKey(WALLET)).toBe(true);
    expect(isValidStellarPublicKey("S" + "A".repeat(55))).toBe(false);
    expect(verifyMerkleProofStructure(makeProof()).valid).toBe(true);
    expect(verifyMerkleProofStructure(makeProof({ merkleRoot: "not-hex" })).valid).toBe(false);
    expect(verifyMerkleProofStructure(makeProof({ amount: "0" })).valid).toBe(false);
    expect(contractIdFromLocation({ search: "?contractId=CXYZ" })).toBe("CXYZ");
  });

  it("verifies phone via OTP, fetches Merkle proof, and submits a fee-sponsored claim to a Stellar wallet", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ challengeId: "chal-1", expiresInSecs: 300 }))
      .mockResolvedValueOnce(
        jsonResponse({
          verificationToken: "tok-verified",
          phone: "+2348012345678",
          contractId: "CCONTRACT123",
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ proof: makeProof() }))
      .mockResolvedValueOnce(
        jsonResponse({
          claimId: "claim-99",
          txHash: "TXSPONSORED001",
          status: "claimed",
          amount: "25000",
          destinationType: "wallet",
          walletAddress: WALLET,
          feeSponsored: true,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    const { container } = render(
      <ClaimPage mode="pull" contractId="CCONTRACT123" apiBaseUrl="https://api.example" />,
    );

    await user.type(screen.getByLabelText("Phone number"), "+2348012345678");
    await user.click(screen.getByRole("button", { name: "Send verification code" }));

    const otpInput = await screen.findByLabelText("Verification code");
    await user.type(otpInput, "654321");
    await user.click(screen.getByRole("button", { name: "Verify phone" }));

    expect(await screen.findByTestId("pull-claim-amount")).toHaveTextContent("25000");
    expect(screen.getByText(/Network fee sponsored/i)).toBeInTheDocument();
    expect(screen.getByText(/Verified proof ready \(1\)/i)).toBeInTheDocument();

    await user.click(screen.getByRole("radio", { name: /Stellar wallet/i }));
    await user.type(screen.getByLabelText("Stellar wallet address"), WALLET);
    await expectNoA11yViolations(container);

    await user.click(screen.getByRole("button", { name: "Claim payout" }));

    expect(await screen.findByText("Payout claimed successfully.")).toBeInTheDocument();
    expect(screen.getByText(/TXSPONSORED001/)).toBeInTheDocument();

    const submitCall = fetchMock.mock.calls[3] as [string, RequestInit];
    expect(submitCall[0]).toBe("https://api.example/payouts/pull-claims/submit");
    expect(JSON.parse(String(submitCall[1].body))).toMatchObject({
      claimId: "claim-99",
      contractId: "CCONTRACT123",
      destinationType: "wallet",
      walletAddress: WALLET,
      sponsoredFee: true,
      proof: [HASH_C],
    });
  });

  it("supports fee-sponsored claim via SDP without requiring a wallet address", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ challengeId: "chal-2", expiresInSecs: 300 }))
      .mockResolvedValueOnce(
        jsonResponse({ verificationToken: "tok-sdp", phone: "+2348012345678" }),
      )
      .mockResolvedValueOnce(jsonResponse({ proof: makeProof() }))
      .mockResolvedValueOnce(
        jsonResponse({
          claimId: "claim-99",
          txHash: "TXSDP001",
          status: "claimed",
          amount: "25000",
          destinationType: "sdp",
          feeSponsored: true,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(<ClaimPage mode="pull" apiBaseUrl="https://api.example" />);
    await user.type(screen.getByLabelText("Phone number"), "+2348012345678");
    await user.click(screen.getByRole("button", { name: "Send verification code" }));
    await user.type(await screen.findByLabelText("Verification code"), "112233");
    await user.click(screen.getByRole("button", { name: "Verify phone" }));

    await screen.findByTestId("pull-claim-amount");
    await user.click(screen.getByRole("button", { name: "Claim payout" }));

    expect(await screen.findByText("Payout claimed successfully.")).toBeInTheDocument();
    const submitCall = fetchMock.mock.calls[3] as [string, RequestInit];
    expect(JSON.parse(String(submitCall[1].body))).toMatchObject({
      destinationType: "sdp",
      sponsoredFee: true,
    });
  });

  it("rejects double claims with a clear message when proof is already claimed or server returns 409", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ challengeId: "chal-3", expiresInSecs: 300 }))
      .mockResolvedValueOnce(
        jsonResponse({ verificationToken: "tok-dup", phone: "+2348012345678" }),
      )
      .mockResolvedValueOnce(jsonResponse({ proof: makeProof() }))
      .mockResolvedValueOnce(
        jsonResponse({ code: "ALREADY_CLAIMED", message: "Double claim rejected" }, 409),
      );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(<ClaimPage mode="pull" apiBaseUrl="https://api.example" />);
    await user.type(screen.getByLabelText("Phone number"), "+2348012345678");
    await user.click(screen.getByRole("button", { name: "Send verification code" }));
    await user.type(await screen.findByLabelText("Verification code"), "999999");
    await user.click(screen.getByRole("button", { name: "Verify phone" }));

    await screen.findByTestId("pull-claim-amount");
    await user.click(screen.getByRole("button", { name: "Claim payout" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /This payout has already been claimed\. Duplicate claims are rejected\./i,
      );
    });
    // Claim button disappears once marked claimed, preventing further submissions
    expect(screen.queryByRole("button", { name: "Claim payout" })).not.toBeInTheDocument();
  });

  it("blocks submission up front when fetched proof is already marked claimed", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ challengeId: "chal-4", expiresInSecs: 300 }))
      .mockResolvedValueOnce(
        jsonResponse({ verificationToken: "tok-done", phone: "+2348012345678" }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ proof: makeProof({ claimed: true, txHash: "TXEXISTING77" }) }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(<ClaimPage mode="pull" apiBaseUrl="https://api.example" />);
    await user.type(screen.getByLabelText("Phone number"), "+2348012345678");
    await user.click(screen.getByRole("button", { name: "Send verification code" }));
    await user.type(await screen.findByLabelText("Verification code"), "123456");
    await user.click(screen.getByRole("button", { name: "Verify phone" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/already been claimed/i);
    expect(screen.getByText(/TXEXISTING77/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Claim payout" })).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("has every pull-claim translation key present across English, Hausa, Yoruba, and Igbo", () => {
    const pullKeys = [
      "pull.heading",
      "pull.phoneLabel",
      "pull.sendCode",
      "pull.otpLabel",
      "pull.verifyCode",
      "pull.proofLabel",
      "pull.feeSponsored",
      "pull.destWallet",
      "pull.destSdp",
      "pull.submitClaim",
      "pull.alreadyClaimed",
      "pull.claimedSuccess",
    ] as const;

    for (const locale of ["en", "ha", "yo", "ig"] as ClaimLocale[]) {
      for (const key of pullKeys) {
        const value = claimT(locale, key);
        expect(value).not.toBe(key);
        expect(value.length).toBeGreaterThan(0);
      }
    }
  });
});
