/// <reference types="node" />
import { describe, it, expect, vi } from "vitest";
import { bpsPercent, mediationMessage, signAction } from "./mediation";

describe("mediationMessage (issue #582)", () => {
  // Same text api/test/mediation.test.ts pins: the API refuses a signature
  // over anything else.
  it("matches the API's canonical text for an offer", () => {
    expect(
      mediationMessage("CABC", 1_800_000_000, { action: "offer", offerType: "split", cooperativeBps: 9_200, body: "Accept grade B at 92%" }),
    ).toBe(
      [
        "HarvestLock mediation v1",
        "contract: CABC",
        "issued: 1800000000",
        "action: offer",
        "offer: split",
        "cooperative_bps: 9200",
        "text: Accept grade B at 92%",
      ].join("\n"),
    );
  });

  it("covers the other actions", () => {
    expect(mediationMessage("C", 1, { action: "message", body: "hi" })).toBe("HarvestLock mediation v1\ncontract: C\nissued: 1\naction: message\ntext: hi");
    expect(mediationMessage("C", 1, { action: "offer", offerType: "resume", cooperativeBps: null, body: "go" })).toBe(
      "HarvestLock mediation v1\ncontract: C\nissued: 1\naction: offer\noffer: resume\ntext: go",
    );
    expect(mediationMessage("C", 1, { action: "accept", offerId: "u" })).toBe("HarvestLock mediation v1\ncontract: C\nissued: 1\naction: accept\noffer_id: u");
    expect(mediationMessage("C", 1, { action: "withdraw", offerId: "u" })).toContain("action: withdraw\noffer_id: u");
  });

  it("signs the text with the time in whole seconds", async () => {
    const sign = vi.fn().mockResolvedValue("SIG");
    const out = await signAction(sign, "C", "GADDR", { action: "accept", offerId: "u" }, () => 1_800_000_000_999);
    expect(out).toEqual({ issuedAt: 1_800_000_000, signature: "SIG" });
    expect(sign).toHaveBeenCalledWith("HarvestLock mediation v1\ncontract: C\nissued: 1800000000\naction: accept\noffer_id: u", "GADDR");
  });

  it("formats basis points as a percent", () => {
    expect(bpsPercent(9_200)).toBe("92%");
    expect(bpsPercent(9_250)).toBe("92.5%");
    expect(bpsPercent(9_255)).toBe("92.55%");
    expect(bpsPercent(0)).toBe("0%");
  });
});

describe("mediation.ts (coop-pwa copy)", () => {
  // Same arrangement as fxEstimate.ts: until shared packages exist (#584),
  // this is a copy of buyer-app's module, and must not drift from it.
  it("is byte-for-byte the same as buyer-app/src/mediation.ts", async () => {
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const here = dirname(fileURLToPath(import.meta.url));
    const normalise = (s: string) => s.replace(/\r\n/g, "\n");
    expect(normalise(readFileSync(join(here, "mediation.ts"), "utf8"))).toBe(
      normalise(readFileSync(join(here, "..", "..", "buyer-app", "src", "mediation.ts"), "utf8")),
    );
  });
});
