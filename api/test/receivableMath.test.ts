import { describe, expect, it } from "vitest";
import { calculateRepaymentCap, MAX_RECEIVABLE_AMOUNT } from "../src/receivableMath.js";

describe("receivable repayment cap", () => {
  it("adds a one-time basis-point fee, rounded down to token units", () => {
    expect(calculateRepaymentCap(10_000n, 125)).toBe(10_125n);
    expect(calculateRepaymentCap(1n, 1)).toBe(1n);
  });

  it("rejects rates and caps outside the contract's supported range", () => {
    expect(() => calculateRepaymentCap(1n, 0)).toThrow(/rateBps/);
    expect(() => calculateRepaymentCap(1n, 10_001)).toThrow(/rateBps/);
    expect(() => calculateRepaymentCap(MAX_RECEIVABLE_AMOUNT, 1)).toThrow(/repayment cap/);
  });
});
