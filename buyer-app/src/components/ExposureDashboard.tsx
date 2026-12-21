import { useMemo, useState } from "react";

export interface ExposureItem {
  contractId: string;
  status: string;
  amount: number;
  crop: string;
  region: string;
  cooperative: string;
  expectedVolumeKg: number;
  deliveredVolumeKg: number;
  deadlineIso: string;
}

interface ExposureDashboardProps {
  items: ExposureItem[];
  onExportCsv?: (csv: string) => void;
  now?: Date;
}

const TERMINAL = new Set(["Settled", "Cancelled"]);

export function buildExposureCsv(items: readonly ExposureItem[]): string {
  const header = "contract_id,status,amount,crop,region,cooperative,expected_volume_kg,delivered_volume_kg,deadline_iso";
  const rows = items.map((i) =>
    [i.contractId, i.status, i.amount, i.crop, i.region, i.cooperative, i.expectedVolumeKg, i.deliveredVolumeKg, i.deadlineIso].join(","),
  );
  return [header, ...rows].join("\n");
}

export function ExposureDashboard({ items, onExportCsv, now = new Date() }: ExposureDashboardProps) {
  const [statusFilter, setStatusFilter] = useState("");
  const [cropFilter, setCropFilter] = useState("");
  const [regionFilter, setRegionFilter] = useState("");

  const crops = useMemo(() => [...new Set(items.map((i) => i.crop))].sort(), [items]);
  const regions = useMemo(() => [...new Set(items.map((i) => i.region))].sort(), [items]);
  const statuses = useMemo(() => [...new Set(items.map((i) => i.status))].sort(), [items]);

  const filtered = useMemo(
    () =>
      items.filter((i) => {
        if (statusFilter && i.status !== statusFilter) return false;
        if (cropFilter && i.crop !== cropFilter) return false;
        if (regionFilter && i.region !== regionFilter) return false;
        return true;
      }),
    [items, statusFilter, cropFilter, regionFilter],
  );

  const metrics = useMemo(() => {
    let locked = 0;
    let atRisk = 0;
    let dueThisMonth = 0;
    let delivered = 0;
    let expected = 0;
    const byCrop = new Map<string, number>();

    for (const item of filtered) {
      delivered += item.deliveredVolumeKg;
      expected += item.expectedVolumeKg;
      byCrop.set(item.crop, (byCrop.get(item.crop) ?? 0) + item.amount);
      if (!TERMINAL.has(item.status)) {
        locked += item.amount;
        const d = new Date(item.deadlineIso);
        if (item.status === "Disputed" || d.getTime() < now.getTime()) {
          atRisk += item.amount;
        }
        if (d.getUTCFullYear() === now.getUTCFullYear() && d.getUTCMonth() === now.getUTCMonth()) {
          dueThisMonth += item.amount;
        }
      }
    }

    const total = filtered.reduce((s, i) => s + i.amount, 0);
    const cropRows = [...byCrop.entries()]
      .map(([name, amount]) => ({
        name,
        amount,
        sharePct: total > 0 ? Math.round((amount / total) * 10000) / 100 : 0,
      }))
      .sort((a, b) => b.amount - a.amount);

    return { locked, atRisk, dueThisMonth, delivered, expected, cropRows };
  }, [filtered, now]);

  return (
    <section aria-labelledby="exposure-heading">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h2 id="exposure-heading">Procurement Exposure</h2>
        <button
          type="button"
          onClick={() => onExportCsv?.(buildExposureCsv(filtered))}
        >
          Export CSV
        </button>
      </div>

      <div style={{ display: "flex", gap: "0.75rem", marginBottom: "1rem" }}>
        <label>
          Status
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
            <option value="">All</option>
            {statuses.map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
        </label>
        <label>
          Crop
          <select value={cropFilter} onChange={(e) => setCropFilter(e.target.value)}>
            <option value="">All</option>
            {crops.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </label>
        <label>
          Region
          <select value={regionFilter} onChange={(e) => setRegionFilter(e.target.value)}>
            <option value="">All</option>
            {regions.map((r) => (
              <option key={r} value={r}>{r}</option>
            ))}
          </select>
        </label>
      </div>

      <dl style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: "1rem" }}>
        <div>
          <dt>Total Capital Locked</dt>
          <dd>{metrics.locked.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Capital at Risk</dt>
          <dd>{metrics.atRisk.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Due This Month</dt>
          <dd>{metrics.dueThisMonth.toLocaleString()}</dd>
        </div>
        <div>
          <dt>Delivered / Expected (kg)</dt>
          <dd>{metrics.delivered.toLocaleString()} / {metrics.expected.toLocaleString()}</dd>
        </div>
      </dl>

      <h3>Concentration by Crop</h3>
      <table>
        <thead>
          <tr>
            <th scope="col">Crop</th>
            <th scope="col">Amount</th>
            <th scope="col">Share (%)</th>
          </tr>
        </thead>
        <tbody>
          {metrics.cropRows.map((row) => (
            <tr key={row.name}>
              <td>{row.name}</td>
              <td>{row.amount.toLocaleString()}</td>
              <td>{row.sharePct}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
