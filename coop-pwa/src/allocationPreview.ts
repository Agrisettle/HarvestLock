import type { AllocationMember } from "./api";

/**
 * #565: each member's expected payout under full delivery, partial
 * delivery and a grade downgrade, before the lead signs `set_allocation`.
 *
 * `splitLargestRemainder` below is a deliberate, byte-for-byte copy of
 * api/src/payouts/payouts.ts's function of the same name (the contract's
 * actual rounding rule for member payouts) -- not an import, because
 * coop-pwa is a standalone Vite app with its own bundle budget (#563) and
 * api is a Node-only package never built for the browser. Keeping the
 * exact same algorithm in both places, and the same test vectors in both
 * test suites (see allocationPreview.test.ts here and
 * payouts.test.ts/sdpPayouts.test.ts in api), is how the two are kept
 * from drifting apart. If one changes, the other -- and both test files
 * -- must change with it.
 */
export function splitLargestRemainder(total: bigint, members: { id: string; shareBps: number }[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  const fractions: { id: string; remainder: bigint }[] = [];
  let allocated = 0n;
  let totalBps = 0;
  for (const m of members) {
    totalBps += m.shareBps;
    const numerator = total * BigInt(m.shareBps);
    const amount = numerator / 10_000n;
    out.set(m.id, amount);
    allocated += amount;
    fractions.push({ id: m.id, remainder: numerator % 10_000n });
  }
  if (totalBps !== 10_000) return out;
  fractions.sort((a, b) => (a.remainder === b.remainder ? a.id.localeCompare(b.id) : a.remainder > b.remainder ? -1 : 1));
  let leftover = total - allocated;
  while (leftover > 0n) {
    let gave = false;
    for (const f of fractions) {
      if (leftover <= 0n) break;
      if (f.remainder === 0n && fractions.some((x) => x.remainder > 0n)) continue;
      out.set(f.id, (out.get(f.id) ?? 0n) + 1n);
      leftover -= 1n;
      gave = true;
    }
    if (!gave) break;
  }
  return out;
}

export type DeliveryScenarioId = "fullDelivery" | "partialDelivery" | "gradeDowngrade";

export interface DeliveryScenario {
  id: DeliveryScenarioId;
  /** Settlement rate in basis points applied to the contract's total amount (e.g. 10000 = full value). */
  settlementBps: number;
}

export interface MemberPreviewRow {
  memberHash: string;
  shareBps: number;
  amount: bigint;
  /** True for the member(s) who received the +1 unit remainder, if any were handed out. */
  gotRemainder: boolean;
}

export interface ScenarioPreview {
  scenario: DeliveryScenarioId;
  settlementBps: number;
  payableTotal: bigint;
  rows: MemberPreviewRow[];
  /** payableTotal minus the sum of member rows -- what the cooperative keeps when shares sum to under 10000 bps. */
  cooperativeRemainder: bigint;
}

/**
 * Three standard scenarios for the preview table. Partial delivery and the
 * grade downgrade are illustrative defaults (90% and 80% of contract
 * value) matching the ranges used elsewhere in this app's settlement
 * explainer and FX scenario tables; a caller with the commitment's actual
 * current settlement_bps can substitute it for `fullDelivery`.
 */
export function defaultScenarios(currentSettlementBps?: number): DeliveryScenario[] {
  return [
    { id: "fullDelivery", settlementBps: currentSettlementBps && currentSettlementBps > 0 ? currentSettlementBps : 10_000 },
    { id: "partialDelivery", settlementBps: 9_000 },
    { id: "gradeDowngrade", settlementBps: 8_000 },
  ];
}

export function previewAllocation(
  totalAmount: bigint,
  members: AllocationMember[],
  scenario: DeliveryScenario,
): ScenarioPreview {
  const payableTotal = (totalAmount * BigInt(scenario.settlementBps)) / 10_000n;
  const splits = splitLargestRemainder(
    payableTotal,
    members.map((m) => ({ id: m.memberHash, shareBps: m.shareBps })),
  );

  const remainders = new Set<string>();
  const allEqualShare = members.length > 0 && members.every((m) => m.shareBps === members[0]!.shareBps);
  if (allEqualShare) {
    // Only meaningful to call out when shares are otherwise equal and the
    // remainder unit(s) are what actually distinguish amounts; a general
    // "largest fractional remainder" recomputation would duplicate
    // splitLargestRemainder's internals, so this keeps to the common case
    // the UI needs to highlight: who got 1 unit more than an equal split.
    const amounts = members.map((m) => splits.get(m.memberHash) ?? 0n);
    const base = amounts.reduce((min, a) => (a < min ? a : min), amounts[0]!);
    members.forEach((m, i) => {
      if (amounts[i]! > base) remainders.add(m.memberHash);
    });
  }

  const rows: MemberPreviewRow[] = members.map((m) => ({
    memberHash: m.memberHash,
    shareBps: m.shareBps,
    amount: splits.get(m.memberHash) ?? 0n,
    gotRemainder: remainders.has(m.memberHash),
  }));

  const memberTotal = rows.reduce((sum, r) => sum + r.amount, 0n);

  return {
    scenario: scenario.id,
    settlementBps: scenario.settlementBps,
    payableTotal,
    rows,
    cooperativeRemainder: payableTotal - memberTotal,
  };
}

export function previewAllocationScenarios(
  totalAmount: bigint,
  members: AllocationMember[],
  scenarios: DeliveryScenario[] = defaultScenarios(),
): ScenarioPreview[] {
  return scenarios.map((scenario) => previewAllocation(totalAmount, members, scenario));
}
