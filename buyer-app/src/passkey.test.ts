import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkLockPolicy, clearSavedAccount, savedAccount, savedAddress } from "./passkey";

describe("buyer passkey smart wallet (issue #586)", () => {
  beforeEach(() => {
    clearSavedAccount();
  });

  afterEach(() => {
    clearSavedAccount();
    vi.restoreAllMocks();
  });

  it("reads a valid saved passkey account from localStorage and ignores malformed entries", () => {
    expect(savedAddress()).toBeNull();
    localStorage.setItem("harvestlock.buyer.passkey.testnet", "not-json");
    expect(savedAccount()).toBeNull();

    const validAddr = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
    localStorage.setItem(
      "harvestlock.buyer.passkey.testnet",
      JSON.stringify({
        credentialId: "cred-1",
        address: validAddr,
        policy: { dailyLimitStroops: "500000000", largeLockThresholdStroops: "200000000", approverAddress: "GAPPROVER" },
      }),
    );
    expect(savedAddress()).toBe(validAddr);
    expect(savedAccount()?.policy?.approverAddress).toBe("GAPPROVER");
  });

  it("enforces daily limit and flags large locks requiring approver co-signature", () => {
    const policy = {
      dailyLimitStroops: "1000000000",
      largeLockThresholdStroops: "500000000",
      approverAddress: "GAPPROVER11111111111111111111111111111111111111111111111",
    };

    expect(checkLockPolicy("300000000", "0", policy)).toEqual({ allowed: true, requiresApprover: false });
    expect(checkLockPolicy("600000000", "0", policy)).toEqual({ allowed: true, requiresApprover: true });
    const overLimit = checkLockPolicy("600000000", "500000000", policy);
    expect(overLimit.allowed).toBe(false);
    if (!overLimit.allowed) {
      expect(overLimit.reason).toMatch(/daily organisation limit/i);
    }
  });
});
