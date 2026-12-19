/**
 * PRD §4.2's must-have "Reflector FX display as a range, labelled an
 * estimate" (issue #8).
 *
 * The midpoint copies the contract's own `resolve_fx_shortfall` math
 * (HarvestLock-Contracts, contracts/escrow/src/lib.rs) so the estimate
 * and the real settlement figure come from the same formula:
 *
 *   owed       = denominated_amount * settlement_bps / 10_000
 *   fx_total   = owed * price / 10^decimals
 *
 * All integer (BigInt) arithmetic with truncating division, exactly as
 * the contract's i128 math does, so no float rounding creeps in.
 */

/**
 * Reflector's fiat-rate oracle reports prices with 14 decimals. The
 * contract reads this live from the oracle at settlement, but documents it
 * as immutable (write-once, and SEP-40 says it "should never change"; see
 * docs/reflector-decimals-assumption.md in the contracts repo). The API
 * doesn't expose it, so it's pinned here. If it ever changed, this
 * estimate would be off by a power of ten, and so would the contract's
 * conversion.
 */
export const REFLECTOR_DECIMALS = 14;

/**
 * Half-width of the displayed range, in basis points (500 = ±5%).
 *
 * This is a display choice, not a forecast. Nothing queryable today gives
 * a principled bound: the API exposes only the latest quote, not
 * Reflector's history. A fixed band is honest about that. It shows
 * movement is expected without pretending to know how much. ±5% is
 * roughly the size of a bad month for a managed emerging-market currency
 * against USD, so it reads as "this can move", not "this is a quote".
 * The real settlement rate can still land outside it, and the UI says so.
 */
export const FX_ESTIMATE_BAND_BPS = 500;

const BPS = 10_000n;

export interface FxEstimate {
  low: bigint;
  mid: bigint;
  high: bigint;
}

/**
 * Converts a commitment's `denominated_amount` (7-decimal units of the
 * price asset) into settlement-token units at `price`, then widens it to
 * a ±`bandBps` range. `settlementBps` defaults to full delivery at the
 * top grade (10_000), the right assumption before delivery is confirmed.
 */
export function fxEstimate(
  denominatedAmount: bigint,
  price: bigint,
  {
    settlementBps = 10_000,
    decimals = REFLECTOR_DECIMALS,
    bandBps = FX_ESTIMATE_BAND_BPS,
  }: { settlementBps?: number; decimals?: number; bandBps?: number } = {},
): FxEstimate {
  const owed = (denominatedAmount * BigInt(settlementBps)) / BPS;
  const mid = (owed * price) / 10n ** BigInt(decimals);
  return {
    low: (mid * (BPS - BigInt(bandBps))) / BPS,
    mid,
    high: (mid * (BPS + BigInt(bandBps))) / BPS,
  };
}

/**
 * FX scenario simulator (issue #576): what each party gets if the price
 * asset (e.g. the naira) moves against the settlement token before
 * settlement.
 *
 * Under PRD §4.2 option (b), the cooperative is owed `denominated_amount`
 * in the price asset, whatever the rate does. The buyer carries the FX
 * risk: at settlement the contract converts that figure at the day's rate
 * (`resolve_fx_shortfall`). If the result is more than is escrowed, the
 * buyer tops up the difference; if less, the remainder goes back to the
 * buyer.
 *
 * `movePct` is how much the price asset moves against the settlement
 * token: -30 means it buys 30% fewer settlement-token units than today
 * (the naira weakens 30%), +10 that it buys 10% more. The scenario rate
 * goes through the same `fxEstimate` midpoint the estimate range uses, so
 * the simulator and the estimate can't drift apart.
 *
 * Deliberately not modelled, because the API doesn't expose them: an
 * agreed FX collar (`fx_floor`/`fx_cap`), a floor price, and tranches the
 * buyer already reclaimed. Each can only shrink the gap the contract
 * charges; the simulator shows the uncapped figure and the UI says so.
 */
export interface FxScenario {
  /** The move applied, in whole percent (negative: the price asset weakens). */
  movePct: number;
  /** Scenario oracle price, at the oracle's own decimals. */
  price: bigint;
  /** What the cooperative is owed in the price asset (7-decimal units); unchanged by the move. */
  owedDenominated: bigint;
  /** The same figure converted into the settlement token at the scenario rate. */
  settlementTotal: bigint;
  /** Extra the buyer pays in if `settlementTotal` is above `escrowed`. */
  buyerTopUp: bigint;
  /** What goes back to the buyer if `settlementTotal` is below `escrowed`. */
  buyerRefund: bigint;
  /** `buyerTopUp` or `buyerRefund` converted back into the price asset at the scenario rate. */
  gapDenominated: bigint;
}

/** The fixed scenarios the issue asks for: the price asset moves 10%, 30% or 50% either way. */
export const FX_SCENARIO_MOVES = [-50, -30, -10, 10, 30, 50] as const;

/** Slider bounds: a 100% fall would price the asset at zero, which no oracle quotes. */
export const FX_SCENARIO_MIN_MOVE = -90;
export const FX_SCENARIO_MAX_MOVE = 200;

export function fxScenario(
  denominatedAmount: bigint,
  price: bigint,
  movePct: number,
  {
    escrowed,
    settlementBps = 10_000,
    decimals = REFLECTOR_DECIMALS,
  }: { escrowed: bigint; settlementBps?: number; decimals?: number },
): FxScenario {
  if (!Number.isInteger(movePct) || movePct < FX_SCENARIO_MIN_MOVE || movePct > FX_SCENARIO_MAX_MOVE) {
    throw new RangeError(
      `movePct must be a whole number from ${FX_SCENARIO_MIN_MOVE} to ${FX_SCENARIO_MAX_MOVE}, got ${movePct}`,
    );
  }
  const scenarioPrice = (price * BigInt(100 + movePct)) / 100n;
  const owedDenominated = (denominatedAmount * BigInt(settlementBps)) / BPS;
  const { mid: settlementTotal } = fxEstimate(denominatedAmount, scenarioPrice, {
    settlementBps,
    decimals,
    bandBps: 0,
  });
  const buyerTopUp = settlementTotal > escrowed ? settlementTotal - escrowed : 0n;
  const buyerRefund = escrowed > settlementTotal ? escrowed - settlementTotal : 0n;
  const gap = buyerTopUp > 0n ? buyerTopUp : buyerRefund;
  const gapDenominated = scenarioPrice > 0n ? (gap * 10n ** BigInt(decimals)) / scenarioPrice : 0n;
  return {
    movePct,
    price: scenarioPrice,
    owedDenominated,
    settlementTotal,
    buyerTopUp,
    buyerRefund,
    gapDenominated,
  };
}
