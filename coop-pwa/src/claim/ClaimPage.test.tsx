import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ClaimPage, tokenFromLocation } from "./ClaimPage";
import { claimT, detectClaimLocale, type ClaimLocale } from "./claimI18n";

const token = "a".repeat(48);

function claimResponse(choice: "cash_out" | "keep" | null = null) {
  return {
    claim: {
      token,
      contractId: "CABC123",
      tranche: "remainder",
      amount: "12500",
      status: "pending",
      choice,
      expiresAt: "2027-01-18T00:00:00.000Z",
      commitment: {
        contractId: "CABC123",
        status: "Settled",
        totalAmount: "100000",
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    },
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

describe("ClaimPage", () => {
  it("reads a token from a query string or a /claim/:token path", () => {
    expect(tokenFromLocation({ search: `?token=${token}`, pathname: "/claim.html" })).toBe(token);
    expect(tokenFromLocation({ search: "", pathname: `/claim/${token}` })).toBe(token);
    expect(tokenFromLocation({ search: "", pathname: "/claim" })).toBe("");
  });

  it("verifies the invite, shows amount and source commitment, and records a choice", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(claimResponse()))
      .mockResolvedValueOnce(jsonResponse(claimResponse("cash_out")));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();

    render(<ClaimPage token={token} apiBaseUrl="https://api.example" />);

    expect(await screen.findByTestId("claim-amount")).toHaveTextContent("12500");
    expect(screen.getByText("Final payment")).toBeInTheDocument();
    expect(screen.getByText("CABC123")).toBeInTheDocument();
    expect(screen.getByText("Settled")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(`https://api.example/payouts/claim/${token}`);

    await user.click(screen.getByRole("button", { name: /Cash out now/ }));
    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.example/payouts/claim/${token}/choice`,
      expect.objectContaining({ method: "POST", body: JSON.stringify({ choice: "cash_out" }) }),
    );
    expect(await screen.findByText("You chose to cash out.")).toBeInTheDocument();
  });

  it("shows an error for an invalid or expired invite", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse({ message: "claim invite has expired" }, 410)),
    );
    render(<ClaimPage token={token} apiBaseUrl="https://api.example" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("claim invite has expired");
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("offers English, Hausa, Yoruba and Igbo copy", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(claimResponse())));
    const user = userEvent.setup();
    render(<ClaimPage token={token} apiBaseUrl="https://api.example" />);
    await screen.findByTestId("claim-amount");

    const languages: [ClaimLocale, string][] = [
      ["ha", "Karɓi kuɗin ku"],
      ["yo", "Gba owó rẹ"],
      ["ig", "Nata ego gị"],
      ["en", "Receive your payment"],
    ];
    for (const [code, title] of languages) {
      await user.selectOptions(screen.getByRole("combobox"), code);
      expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
    }
  });

  it("has every claim key translated in all four catalogs", () => {
    const keys = [
      "title",
      "subtitle",
      "loading",
      "amountLabel",
      "commitmentLabel",
      "statusLabel",
      "trancheLabel",
      "createdLabel",
      "choicePrompt",
      "cashOut",
      "cashOutHint",
      "keep",
      "keepHint",
      "chosenCash",
      "chosenKeep",
      "errorLoad",
      "errorChoice",
      "invalidToken",
      "retry",
      "languageLabel",
      "tranche.advance1",
      "tranche.advance2",
      "tranche.remainder",
    ] as const;
    for (const locale of ["en", "ha", "yo", "ig"] as const) {
      for (const key of keys) {
        const value = claimT(locale, key);
        expect(value).not.toBe(key);
        expect(value.length).toBeGreaterThan(0);
      }
    }
  });

  it("detects a stored locale before the browser language", () => {
    localStorage.setItem("harvestlock.locale", "yo");
    expect(detectClaimLocale("ha-NG")).toBe("yo");
    localStorage.removeItem("harvestlock.locale");
    expect(detectClaimLocale("ha-NG")).toBe("ha");
    expect(detectClaimLocale("fr-FR")).toBe("en");
  });

  it("waits for the fetch before showing the loading state finished", async () => {
    let resolveFetch!: (r: Response) => void;
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise<Response>((r) => (resolveFetch = r))));
    render(<ClaimPage token={token} apiBaseUrl="https://api.example" />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading your payment");
    resolveFetch(jsonResponse(claimResponse()));
    await waitFor(() => expect(screen.getByTestId("claim-amount")).toBeInTheDocument());
  });
});
