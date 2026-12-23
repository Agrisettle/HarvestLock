import { useMemo, useState } from "react";
import { computeIdleCapitalCost, type TreasuryCommitmentInput } from "../treasury";

interface TreasuryViewProps {
  commitments: TreasuryCommitmentInput[];
  defaultCostOfCapitalPct?: number;
  defaultEscrowYieldPct?: number;
  now?: Date;
}

export function TreasuryView({
  commitments,
  defaultCostOfCapitalPct = 25,
  defaultEscrowYieldPct = 8,
  now = new Date(),
}: TreasuryViewProps) {
  const [costPct, setCostPct] = useState(defaultCostOfCapitalPct);
  const [yieldPct, setYieldPct] = useState(defaultEscrowYieldPct);

  const summary = useMemo(
    () =>
      computeIdleCapitalCost(
        commitments,
        Math.round(costPct * 100),
        Math.round(yieldPct * 100),
        now,
      ),
    [commitments, costPct, yieldPct, now],
  );

  return (
    <section aria-labelledby="treasury-heading">
      <h2 id="treasury-heading">Treasury &amp; Idle Capital Cost</h2>

      <div style={{ display: "flex", gap: "1rem", marginBottom: "1rem" }}>
        <label>
          Annual Cost of Capital (%)
          <input
            type="number"
            min={0}
            step={0.5}
            value={costPct}
            onChange={(e) => setCostPct(Number(e.target.value) || 0)}
          />
        </label>
        <label>
          Escrow Yield (%)
          <input
            type="number"
            min={0}
            step={0.5}
            value={yieldPct}
            onChange={(e) => setYieldPct(Number(e.target.value) || 0)}
          />
        </label>
      </div>

      <dl style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: "1rem" }}>
        <div>
          <dt>Locked Capital</dt>
          <dd>{summary.totalLockedAmount.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Idle Capital Cost</dt>
          <dd>{summary.totalIdleCost.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Potential Escrow Yield</dt>
          <dd>{summary.totalPotentialYield.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Net Cost</dt>
          <dd>{summary.totalNetCost.toLocaleString()}</dd>
        </div>
      </dl>

      <table>
        <thead>
          <tr>
            <th scope="col">Commitment</th>
            <th scope="col">Amount</th>
            <th scope="col">Locked Days</th>
            <th scope="col">Idle Cost</th>
            <th scope="col">Potential Yield</th>
            <th scope="col">Net Cost</th>
          </tr>
        </thead>
        <tbody>
          {summary.items.map((item) => (
            <tr key={item.contractId}>
              <td>{item.contractId}</td>
              <td>{item.amount.toLocaleString()}</td>
              <td>{item.lockedDays}</td>
              <td>{item.idleCost.toLocaleString()}</td>
              <td>{item.potentialYield.toLocaleString()}</td>
              <td>{item.netCost.toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
