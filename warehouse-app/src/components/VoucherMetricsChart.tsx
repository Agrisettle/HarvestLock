import { useEffect, useState } from "react";
import { getVoucherMetrics, type VoucherMetrics } from "../api";

const pct = (value: number) => `${(value * 100).toFixed(1)}%`;

/**
 * Operator dashboard chart for voucher programme metrics (#530):
 * redemption rate, leakage and supplier concentration. Aggregate only,
 * no personal data.
 */
export function VoucherMetricsChart() {
  const [metrics, setMetrics] = useState<VoucherMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    getVoucherMetrics()
      .then(setMetrics)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }, []);

  if (loading) {
    return <div className="loading-state" role="status" aria-live="polite">Loading voucher metrics…</div>;
  }
  if (error) {
    return <div className="error-banner" role="alert">{error}</div>;
  }
  if (!metrics) return null;

  const statusBars = [
    { label: "Redeemed", count: metrics.redeemedCount, color: "var(--pine)" },
    { label: "Issued (unredeemed)", count: Math.max(0, metrics.issuedCount - metrics.redeemedCount - metrics.expiredCount - metrics.voidCount), color: "var(--gold)" },
    { label: "Expired", count: metrics.expiredCount, color: "var(--signal)" },
    { label: "Void", count: metrics.voidCount, color: "var(--bone-faint)" },
  ];
  const maxCount = Math.max(1, ...statusBars.map((b) => b.count));
  const barWidth = 260;
  const rowHeight = 34;

  return (
    <section className="card" aria-labelledby="voucher-metrics-heading">
      <h2 id="voucher-metrics-heading" style={{ marginTop: 0, fontFamily: "var(--display)" }}>
        Voucher programme metrics
      </h2>
      <dl className="party-grid">
        <div>
          <dt>Redemption rate</dt>
          <dd>{pct(metrics.redemptionRate)} ({metrics.redeemedCount} of {metrics.issuedCount})</dd>
        </div>
        <div>
          <dt>Redemption rate by value</dt>
          <dd>{pct(metrics.redemptionRateByValue)}</dd>
        </div>
        <div>
          <dt>Expired value rate (leakage)</dt>
          <dd>{pct(metrics.leakage.expiredValueRate)} ({metrics.expiredCount} vouchers)</dd>
        </div>
        <div>
          <dt>Average time to redeem</dt>
          <dd>
            {metrics.timeToRedeem.averageHours === null
              ? "—"
              : `${metrics.timeToRedeem.averageHours.toFixed(1)} hours (${metrics.timeToRedeem.sampleSize} redeemed)`}
          </dd>
        </div>
        <div>
          <dt>Suppliers redeeming</dt>
          <dd>{metrics.supplierConcentration.supplierCount}</dd>
        </div>
        <div>
          <dt>Top supplier share / HHI</dt>
          <dd>
            {pct(metrics.supplierConcentration.topSupplierShare)} / {metrics.supplierConcentration.hhi.toFixed(3)}
          </dd>
        </div>
      </dl>

      <svg
        role="img"
        aria-label="Bar chart of voucher outcomes by count"
        viewBox={`0 0 ${barWidth + 150} ${statusBars.length * rowHeight + 8}`}
        width="100%"
        style={{ maxWidth: 520, marginTop: 16 }}
      >
        {statusBars.map((bar, index) => {
          const y = index * rowHeight + 4;
          const width = Math.round((bar.count / maxCount) * barWidth);
          return (
            <g key={bar.label}>
              <text x={0} y={y + 16} fill="var(--bone-dim)" fontSize="12">
                {bar.label}
              </text>
              <rect x={150} y={y + 4} width={width} height={16} rx={3} fill={bar.color} />
              <text x={150 + width + 6} y={y + 16} fill="var(--bone)" fontSize="12">
                {bar.count}
              </text>
            </g>
          );
        })}
      </svg>

      {metrics.supplierConcentration.topSuppliers.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <h3 style={{ fontSize: "1rem" }}>Supplier concentration (top suppliers)</h3>
          <table>
            <thead>
              <tr>
                <th scope="col">Supplier</th>
                <th scope="col">Redemptions</th>
                <th scope="col">Share</th>
              </tr>
            </thead>
            <tbody>
              {metrics.supplierConcentration.topSuppliers.map((supplier) => (
                <tr key={supplier.supplierId}>
                  <td>{supplier.supplierName}</td>
                  <td>{supplier.redemptionCount}</td>
                  <td>{pct(supplier.shareOfRedemptions)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
