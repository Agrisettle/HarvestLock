import { useId, useState } from "react";
import { formatTokenAmount } from "../amount";
import {
  FX_SCENARIO_MAX_MOVE,
  FX_SCENARIO_MIN_MOVE,
  FX_SCENARIO_MOVES,
  fxScenario,
  type FxScenario,
} from "../fxEstimate";

/** Slider step: fine enough to explore, coarse enough to land on the table's rows. */
const SLIDER_STEP = 5;

export interface FxScenarioSimulatorProps {
  /** `oracle_config.denominated_amount`, 7-decimal units of `priceAsset`. */
  denominatedAmount: bigint;
  /** Today's oracle price for `priceAsset`. */
  price: bigint;
  priceAsset: string;
  /** What the buyer has escrowed (or will escrow at lock): the commitment's `total_amount`. */
  escrowed: bigint;
  settlementBps: number;
  /** Starting slider position. */
  initialMovePct?: number;
}

export function describeMove(movePct: number, priceAsset: string): string {
  if (movePct === 0) return `${priceAsset} unchanged`;
  return `${priceAsset} ${movePct < 0 ? "weakens" : "strengthens"} ${Math.abs(movePct)}%`;
}

function buyerOutcome(s: FxScenario, priceAsset: string): string {
  if (s.buyerTopUp > 0n) {
    return `tops up ${formatTokenAmount(s.buyerTopUp)} (≈ ${formatTokenAmount(s.gapDenominated)} ${priceAsset})`;
  }
  if (s.buyerRefund > 0n) {
    return `refunded ${formatTokenAmount(s.buyerRefund)} (≈ ${formatTokenAmount(s.gapDenominated)} ${priceAsset})`;
  }
  return "no top-up or refund";
}

/**
 * FX scenario simulator (issue #576). Shows, for a commitment priced in a
 * local currency, what the cooperative and the buyer each end up with if
 * that currency moves before settlement: the fixed ±10/30/50% rows, plus a
 * slider for any other move. All figures come from `fxScenario`, which
 * reuses the estimate's own conversion (`fxEstimate.ts`).
 */
export function FxScenarioSimulator({
  denominatedAmount,
  price,
  priceAsset,
  escrowed,
  settlementBps,
  initialMovePct = -30,
}: FxScenarioSimulatorProps) {
  const sliderId = useId();
  const [movePct, setMovePct] = useState(initialMovePct);
  const run = (move: number) => fxScenario(denominatedAmount, price, move, { escrowed, settlementBps });
  const custom = run(movePct);
  const rows = [0, ...FX_SCENARIO_MOVES].map(run);

  return (
    <div className="fx-simulator">
      <h3>What if the {priceAsset} moves before settlement?</h3>
      <p className="fx-note">
        The cooperative is owed {formatTokenAmount(custom.owedDenominated)} {priceAsset} whatever the rate does. The
        buyer carries the FX risk: at settlement that amount is converted at the day&apos;s rate and compared with the{" "}
        {formatTokenAmount(escrowed)} escrowed. The buyer tops up any gap, or gets the remainder back.
      </p>

      <label htmlFor={sliderId} className="fx-slider-label">
        Move: <span>{describeMove(movePct, priceAsset)}</span>
      </label>
      <input
        id={sliderId}
        type="range"
        min={FX_SCENARIO_MIN_MOVE}
        max={FX_SCENARIO_MAX_MOVE}
        step={SLIDER_STEP}
        value={movePct}
        aria-valuetext={describeMove(movePct, priceAsset)}
        onChange={(e) => setMovePct(Number(e.target.value))}
      />
      <p className="fx-figure" aria-live="polite">
        With the {describeMove(movePct, priceAsset)}, the cooperative receives{" "}
        <strong>{formatTokenAmount(custom.settlementTotal)}</strong> in the settlement token (
        {formatTokenAmount(custom.owedDenominated)} {priceAsset}); the buyer {buyerOutcome(custom, priceAsset)}.
      </p>

      <div className="tranches-scroll" role="region" aria-label="FX scenarios" tabIndex={0}>
        <table className="tranches fx-scenarios">
          <caption className="fx-note">Payouts per party at fixed moves</caption>
          <thead>
            <tr>
              <th scope="col">Scenario</th>
              <th scope="col">Cooperative receives</th>
              <th scope="col">Buyer pays in total</th>
              <th scope="col">Buyer vs escrow</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.movePct} aria-current={s.movePct === movePct ? "true" : undefined}>
                <th scope="row">{describeMove(s.movePct, priceAsset)}</th>
                <td>
                  {formatTokenAmount(s.settlementTotal)} ({formatTokenAmount(s.owedDenominated)} {priceAsset})
                </td>
                <td>{formatTokenAmount(s.settlementTotal)}</td>
                <td>{buyerOutcome(s, priceAsset)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="fx-note">
        Amounts in the settlement token unless marked {priceAsset}. Illustrative, not a forecast. An FX collar or floor
        price agreed on the contract, and tranches already reclaimed, can only reduce a top-up; they are not shown here.
      </p>
    </div>
  );
}
