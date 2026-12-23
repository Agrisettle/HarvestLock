import { describe, it, expect } from "vitest";
import { splitLargestRemainder, previewAllocation, previewAllocationScenarios, defaultScenarios } from "./allocationPreview";
import type { AllocationMember } from "./api";

/**
 * Shared test vectors with api/test/sdpPayouts.test.ts's "largest-remainder
 * split sums exactly to the payout" (#518/#565): same members, same total,
 * same expected split, asserted against this package's own copy of
 * splitLargestRemainder. If the two ever disagree, one of the two copies
 * has drifted from the contract's actual rounding rule.
 */
describe("splitLargestRemainder (shared vector with api/test/sdpPayouts.test.ts)", () => {
  it("sums exactly to the payout for 3333/3333/3334 bps shares at 10001", () => {
    const members = [
      { id: "m1", shareBps: 3333 },
      { id: "m2", shareBps: 3333 },
      { id: "m3", shareBps: 3334 },
    ];
    const split = splitLargestRemainder(10_001n, members);
    const sum = [...split.values()].reduce((a, b) => a + b, 0n);
    expect(sum).toBe(10_001n);
    expect([...split.values()].sort((a, b) => Number(a - b))).toEqual([3333n, 3333n, 3335n]);
  });

  it("gives the unallocated remainder to the cooperative when shares sum under 10000 bps", () => {
    const members = [
      { id: "m1", shareBps: 4000 },
      { id: "m2", shareBps: 4000 },
    ];
    const split = splitLargestRemainder(1000n, members);
    expect(split.get("m1")).toBe(400n);
    expect(split.get("m2")).toBe(400n);
  });
});

function member(memberHash: string, shareBps: number): AllocationMember {
  return { memberHash, shareBps };
}

describe("previewAllocation (#565)", () => {
  const members = [member("m1", 3333), member("m2", 3333), member("m3", 3334)];

  it("computes full-delivery, partial-delivery and grade-downgrade scenarios that each sum exactly to their payable total", () => {
    const previews = previewAllocationScenarios(10_001n, members);
    expect(previews.map((p) => p.scenario)).toEqual(["fullDelivery", "partialDelivery", "gradeDowngrade"]);
    for (const preview of previews) {
      const memberSum = preview.rows.reduce((sum, r) => sum + r.amount, 0n);
      expect(memberSum + preview.cooperativeRemainder).toBe(preview.payableTotal);
    }
  });

  it("matches the shared test vector at full delivery (10000 bps, no adjustment)", () => {
    const preview = previewAllocation(10_001n, members, { id: "fullDelivery", settlementBps: 10_000 });
    expect(preview.payableTotal).toBe(10_001n);
    const amounts = preview.rows.map((r) => r.amount).sort((a, b) => Number(a - b));
    expect(amounts).toEqual([3333n, 3333n, 3335n]);
  });

  it("highlights which member(s) received the rounding remainder when shares are equal", () => {
    const equalMembers = [member("a", 5000), member("b", 5000)];
    const preview = previewAllocation(1n, equalMembers, { id: "fullDelivery", settlementBps: 10_000 });
    const rowsWithRemainder = preview.rows.filter((r) => r.gotRemainder);
    expect(rowsWithRemainder).toHaveLength(1);
    expect(rowsWithRemainder[0]!.amount).toBe(1n);
  });

  it("scales the payable total down under partial delivery and a grade downgrade", () => {
    const previews = previewAllocationScenarios(10_000n, members, defaultScenarios());
    const [full, partial, downgrade] = previews;
    expect(full!.payableTotal).toBe(10_000n);
    expect(partial!.payableTotal).toBe(9_000n);
    expect(downgrade!.payableTotal).toBe(8_000n);
  });

  it("uses the commitment's current settlement_bps for the full-delivery scenario when given one", () => {
    const scenarios = defaultScenarios(9_500);
    expect(scenarios[0]).toEqual({ id: "fullDelivery", settlementBps: 9_500 });
  });
});
