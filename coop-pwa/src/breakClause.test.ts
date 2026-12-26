import { describe, expect, it } from "vitest";
import {
  breakPenaltyMatches,
  computeBreakPenalty,
  validateBreakReason,
} from "../../packages/core/src/breakClause";

describe("break clause penalty", () => {
  it("rounds up to the next stroop, as the contract does", () => {
    expect(computeBreakPenalty(1_000_000_000n, 500)).toBe(50_000_000n);
    expect(computeBreakPenalty(1n, 1)).toBe(1n);
    expect(computeBreakPenalty(10_001n, 1)).toBe(2n);
    expect(computeBreakPenalty(0n, 500)).toBe(0n);
    expect(computeBreakPenalty(123n, 10_000)).toBe(123n);
  });
  it("rejects invalid inputs", () => {
    expect(() => computeBreakPenalty(-1n, 5)).toThrow();
    expect(() => computeBreakPenalty(1n, 10_001)).toThrow();
    expect(() => computeBreakPenalty(1n, 1.5)).toThrow();
  });
  it("accepts only a quote equal to the calculation", () => {
    const terms = { base: "1000000000", penaltyBps: 500, penalty: "50000000" };
    expect(breakPenaltyMatches(terms)).toBe(true);
    expect(breakPenaltyMatches({ ...terms, penalty: "49999999" })).toBe(false);
    expect(breakPenaltyMatches({ ...terms, base: "x" })).toBe(false);
  });
  it("needs a real reason", () => {
    expect(validateBreakReason("   short ")).not.toBeNull();
    expect(validateBreakReason("The buyer changed the delivery terms")).toBeNull();
    expect(validateBreakReason("x".repeat(501))).not.toBeNull();
  });
});
