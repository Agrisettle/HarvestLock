import { useEffect, useId, useState } from "react";
import type { CommitmentDetail, OracleConfig } from "../api";
import { getOracleConfig, getOracleRate } from "../api";
import { formatTokenAmount } from "../amount";
import {
  FX_SCENARIO_MAX_MOVE,
  FX_SCENARIO_MIN_MOVE,
  FX_SCENARIO_MOVES,
  fxScenario,
  type FxScenario,
} from "../fxEstimate";
import { useI18n, type Translate } from "../i18n";

/** Statuses where no FX conversion will ever run (same set as buyer-app's FxEstimateSection). */
const NO_SETTLEMENT_STATUSES = new Set(["Cancelled", "Defaulted", "Forfeited"]);

const SLIDER_STEP = 5;

type State =
  | { kind: "loading" }
  | { kind: "none" }
  | { kind: "ready"; config: OracleConfig; price: bigint }
  | { kind: "rate-unavailable"; config: OracleConfig; message: string }
  | { kind: "error"; message: string };

function moveLabel(t: Translate, movePct: number, asset: string): string {
  if (movePct === 0) return t("fx.move.none", { asset });
  return t(movePct < 0 ? "fx.move.weaker" : "fx.move.stronger", { asset, pct: Math.abs(movePct) });
}

/**
 * FX scenario simulator for cooperatives (issue #576): for a commitment
 * priced in a local currency, what the cooperative and the buyer each get
 * if that currency moves before settlement. The math is `fxScenario` in
 * `fxEstimate.ts`, a checked copy of buyer-app's module, so both apps show
 * the same figures for the same deal.
 *
 * Renders nothing for a plain deal, or once the deal can no longer settle.
 * Once `resolve_fx_shortfall` has run, the real figure replaces the
 * scenarios.
 */
export function FxScenarioSection({ commitment, contractId }: { commitment: CommitmentDetail; contractId: string }) {
  const { t, intlLocale } = useI18n();
  const sliderId = useId();
  // Tagged with the contract it was read for, so switching commitments shows
  // "loading" instead of the previous deal's figures, without a synchronous
  // setState in the effect.
  const [loaded, setLoaded] = useState<{ contractId: string; state: State } | null>(null);
  const state: State = loaded?.contractId === contractId ? loaded.state : { kind: "loading" };
  const [movePct, setMovePct] = useState(-30);
  const skip = commitment.fx_resolved || NO_SETTLEMENT_STATUSES.has(commitment.status);

  useEffect(() => {
    if (skip) return;
    let cancelled = false;
    getOracleConfig(contractId)
      .then(async ({ config }): Promise<State> => {
        if (!config) return { kind: "none" };
        try {
          const rate = await getOracleRate(contractId);
          return { kind: "ready", config, price: BigInt(rate.price) };
        } catch (err) {
          return { kind: "rate-unavailable", config, message: err instanceof Error ? err.message : String(err) };
        }
      })
      .catch((err: unknown): State => ({ kind: "error", message: err instanceof Error ? err.message : String(err) }))
      .then((next) => {
        if (!cancelled) setLoaded({ contractId, state: next });
      });
    return () => {
      cancelled = true;
    };
  }, [contractId, skip]);

  const fmt = (amount: bigint | string) => formatTokenAmount(amount, undefined, intlLocale);

  if (commitment.fx_resolved) {
    return (
      <section className="fx-section" aria-labelledby={`${sliderId}-heading`}>
        <h2 id={`${sliderId}-heading`}>{t("fx.heading")}</h2>
        <p>{t("fx.resolved", { amount: fmt(commitment.fx_adjusted_total) })}</p>
      </section>
    );
  }
  if (skip || state.kind === "none") return null;

  return (
    <section className="fx-section" aria-labelledby={`${sliderId}-heading`}>
      <h2 id={`${sliderId}-heading`}>{t("fx.heading")}</h2>
      {state.kind === "loading" && <p role="status">{t("fx.loading")}</p>}
      {state.kind === "error" && <p role="status">{t("fx.error", { message: state.message })}</p>}
      {state.kind === "rate-unavailable" && (
        <p role="status">{t("fx.rateUnavailable", { asset: state.config.priceAsset, message: state.message })}</p>
      )}
      {state.kind === "ready" && (
        <Scenarios
          t={t}
          fmt={fmt}
          sliderId={sliderId}
          asset={state.config.priceAsset}
          movePct={movePct}
          onMove={setMovePct}
          run={(move) =>
            fxScenario(BigInt(state.config.denominatedAmount), state.price, move, {
              escrowed: BigInt(commitment.total_amount),
              settlementBps: commitment.status === "Delivered" ? commitment.settlement_bps : 10_000,
            })
          }
          escrowed={commitment.total_amount}
        />
      )}
    </section>
  );
}

function Scenarios({
  t,
  fmt,
  sliderId,
  asset,
  movePct,
  onMove,
  run,
  escrowed,
}: {
  t: Translate;
  fmt: (amount: bigint | string) => string;
  sliderId: string;
  asset: string;
  movePct: number;
  onMove: (move: number) => void;
  run: (move: number) => FxScenario;
  escrowed: string;
}) {
  const custom = run(movePct);
  const rows = [0, ...FX_SCENARIO_MOVES].map(run);
  const buyer = (s: FxScenario) =>
    s.buyerTopUp > 0n
      ? t("fx.buyer.topUp", { amount: fmt(s.buyerTopUp) })
      : s.buyerRefund > 0n
        ? t("fx.buyer.refund", { amount: fmt(s.buyerRefund) })
        : t("fx.buyer.even");

  return (
    <>
      <p>{t("fx.owed", { owed: fmt(custom.owedDenominated), asset, escrowed: fmt(escrowed) })}</p>
      <label htmlFor={sliderId} className="fx-slider-label">
        {t("fx.sliderLabel")} <span>{moveLabel(t, movePct, asset)}</span>
      </label>
      <input
        id={sliderId}
        type="range"
        min={FX_SCENARIO_MIN_MOVE}
        max={FX_SCENARIO_MAX_MOVE}
        step={SLIDER_STEP}
        value={movePct}
        aria-valuetext={moveLabel(t, movePct, asset)}
        onChange={(e) => onMove(Number(e.target.value))}
      />
      <p aria-live="polite">
        {t("fx.headline", {
          move: moveLabel(t, movePct, asset),
          total: fmt(custom.settlementTotal),
          owed: fmt(custom.owedDenominated),
          asset,
          buyer: buyer(custom),
        })}
      </p>
      <div className="fx-scroll" role="region" aria-label={t("fx.tableRegion")} tabIndex={0}>
        <table className="fx-scenarios">
          <caption>{t("fx.caption")}</caption>
          <thead>
            <tr>
              <th scope="col">{t("fx.col.scenario")}</th>
              <th scope="col">{t("fx.col.coop")}</th>
              <th scope="col">{t("fx.col.buyer")}</th>
              <th scope="col">{t("fx.col.gap")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.movePct} aria-current={s.movePct === movePct ? "true" : undefined}>
                <th scope="row">{moveLabel(t, s.movePct, asset)}</th>
                <td>{t("fx.cell.coop", { total: fmt(s.settlementTotal), owed: fmt(s.owedDenominated), asset })}</td>
                <td>{fmt(s.settlementTotal)}</td>
                <td>{buyer(s)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="fx-note">{t("fx.disclaimer", { asset })}</p>
    </>
  );
}
