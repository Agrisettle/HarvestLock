import { describe, it, expect } from "vitest";
import {
  fxEstimate,
  fxScenario,
  FX_ESTIMATE_BAND_BPS,
  FX_SCENARIO_MAX_MOVE,
  FX_SCENARIO_MIN_MOVE,
  FX_SCENARIO_MOVES,
} from "./fxEstimate";

describe("fxEstimate", () => {
  // The worked example from the contract's own resolve_fx_shortfall doc
  // comment: ₦1,000,000 at Reflector price 66_700_000_000 (decimals 14)
  // is 667 USDC, i.e. 6_670_000_000 at 7 decimals.
  it("matches the contract's worked example at the midpoint", () => {
    const { mid } = fxEstimate(10_000_000_000_000n, 66_700_000_000n);
    expect(mid).toBe(6_670_000_000n);
  });

  it("widens the midpoint by ±5% by default", () => {
    expect(FX_ESTIMATE_BAND_BPS).toBe(500);
    const { low, high } = fxEstimate(10_000_000_000_000n, 66_700_000_000n);
    expect(low).toBe(6_336_500_000n);
    expect(high).toBe(7_003_500_000n);
  });

  it("applies settlement_bps before converting, same order as the contract", () => {
    const { mid } = fxEstimate(10_000_000_000_000n, 66_700_000_000n, { settlementBps: 9_000 });
    expect(mid).toBe(6_003_000_000n);
  });

  it("truncates like the contract's integer division, never rounds up", () => {
    const { mid } = fxEstimate(3n, 1n, { decimals: 0, settlementBps: 3_333 });
    // 3 * 3333 / 10000 = 0.9999 -> 0
    expect(mid).toBe(0n);
  });

  it("accepts a custom band", () => {
    const { low, mid, high } = fxEstimate(10_000_000n, 100_000_000_000_000n, { bandBps: 1_000 });
    expect(mid).toBe(10_000_000n);
    expect(low).toBe(9_000_000n);
    expect(high).toBe(11_000_000n);
  });
});

describe("fxScenario (issue #576)", () => {
  // Same worked example: ₦1,000,000 at 66_700_000_000 is 667 USDC; escrow
  // funded at a better rate holds only 650 USDC, so the buyer owes 17.
  const NGN = 10_000_000_000_000n;
  const PRICE = 66_700_000_000n;
  const ESCROWED = 6_500_000_000n;

  it("reproduces the contract's 17 USDC shortfall with no move", () => {
    const s = fxScenario(NGN, PRICE, 0, { escrowed: ESCROWED });
    expect(s.settlementTotal).toBe(6_670_000_000n);
    expect(s.buyerTopUp).toBe(170_000_000n);
    expect(s.buyerRefund).toBe(0n);
    // 17 USDC back at the same rate, truncated: ₦25,487.2563718
    expect(s.gapDenominated).toBe(254_872_563_718n);
  });

  it("keeps the cooperative's naira amount fixed whatever the move", () => {
    for (const move of [FX_SCENARIO_MIN_MOVE, ...FX_SCENARIO_MOVES, FX_SCENARIO_MAX_MOVE]) {
      expect(fxScenario(NGN, PRICE, move, { escrowed: ESCROWED }).owedDenominated).toBe(NGN);
    }
  });

  it("covers the issue's ±10/30/50% moves", () => {
    const at = (move: number) => fxScenario(NGN, PRICE, move, { escrowed: ESCROWED });
    expect(at(-50)).toMatchObject({ price: 33_350_000_000n, settlementTotal: 3_335_000_000n, buyerRefund: 3_165_000_000n, buyerTopUp: 0n });
    expect(at(-30)).toMatchObject({ settlementTotal: 4_669_000_000n, buyerRefund: 1_831_000_000n });
    expect(at(-10)).toMatchObject({ settlementTotal: 6_003_000_000n, buyerRefund: 497_000_000n });
    expect(at(10)).toMatchObject({ settlementTotal: 7_337_000_000n, buyerTopUp: 837_000_000n });
    expect(at(30)).toMatchObject({ settlementTotal: 8_671_000_000n, buyerTopUp: 2_171_000_000n });
    expect(at(50)).toMatchObject({ price: 100_050_000_000n, settlementTotal: 10_005_000_000n, buyerTopUp: 3_505_000_000n, buyerRefund: 0n });
  });

  it("handles the extreme ends of the slider", () => {
    const crash = fxScenario(NGN, PRICE, FX_SCENARIO_MIN_MOVE, { escrowed: ESCROWED });
    expect(crash.settlementTotal).toBe(667_000_000n);
    expect(crash.buyerRefund).toBe(5_833_000_000n);
    const surge = fxScenario(NGN, PRICE, FX_SCENARIO_MAX_MOVE, { escrowed: ESCROWED });
    expect(surge.settlementTotal).toBe(20_010_000_000n);
    expect(surge.buyerTopUp).toBe(13_510_000_000n);
  });

  it("returns zeros instead of dividing by zero when the scenario price truncates to 0", () => {
    const s = fxScenario(NGN, 1n, FX_SCENARIO_MIN_MOVE, { escrowed: ESCROWED });
    expect(s.price).toBe(0n);
    expect(s.settlementTotal).toBe(0n);
    expect(s.buyerRefund).toBe(ESCROWED);
    expect(s.gapDenominated).toBe(0n);
  });

  it("shows neither top-up nor refund when the conversion matches escrow exactly", () => {
    const s = fxScenario(NGN, PRICE, 0, { escrowed: 6_670_000_000n });
    expect(s.buyerTopUp).toBe(0n);
    expect(s.buyerRefund).toBe(0n);
    expect(s.gapDenominated).toBe(0n);
  });

  it("uses fxEstimate's own conversion, including settlement_bps", () => {
    for (const move of FX_SCENARIO_MOVES) {
      const s = fxScenario(NGN, PRICE, move, { escrowed: ESCROWED, settlementBps: 9_000 });
      expect(s.settlementTotal).toBe(fxEstimate(NGN, s.price, { settlementBps: 9_000 }).mid);
      expect(s.owedDenominated).toBe(9_000_000_000_000n);
    }
  });

  it("rejects moves outside the slider's range or not whole", () => {
    expect(() => fxScenario(NGN, PRICE, FX_SCENARIO_MIN_MOVE - 1, { escrowed: ESCROWED })).toThrow(RangeError);
    expect(() => fxScenario(NGN, PRICE, FX_SCENARIO_MAX_MOVE + 1, { escrowed: ESCROWED })).toThrow(RangeError);
    expect(() => fxScenario(NGN, PRICE, 2.5, { escrowed: ESCROWED })).toThrow(RangeError);
    expect(() => fxScenario(NGN, PRICE, Number.NaN, { escrowed: ESCROWED })).toThrow(RangeError);
  });
});
