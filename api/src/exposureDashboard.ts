/**
 * Procurement exposure aggregation & CSV export for buyers (#554).
 */

export interface CommitmentExposureItem {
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

export interface ExposureFilter {
  status?: string;
  crop?: string;
  region?: string;
  cooperative?: string;
}

export interface ConcentrationBucket {
  name: string;
  amount: number;
  sharePct: number;
  count: number;
}

export interface ExposureSummary {
  totalCapitalLocked: number;
  capitalAtRisk: number;
  dueThisMonth: number;
  capitalByStatus: Record<string, number>;
  deliveredVolumeKg: number;
  expectedVolumeKg: number;
  fulfillmentPct: number;
  concentrationByCrop: ConcentrationBucket[];
  concentrationByRegion: ConcentrationBucket[];
  concentrationByCooperative: ConcentrationBucket[];
}

const TERMINAL_STATUSES = new Set(["Settled", "Cancelled"]);
const AT_RISK_STATUSES = new Set(["Disputed"]);

export function filterExposureItems(
  items: readonly CommitmentExposureItem[],
  filter: ExposureFilter,
): CommitmentExposureItem[] {
  return items.filter((item) => {
    if (filter.status && item.status !== filter.status) return false;
    if (filter.crop && item.crop !== filter.crop) return false;
    if (filter.region && item.region !== filter.region) return false;
    if (filter.cooperative && item.cooperative !== filter.cooperative) return false;
    return true;
  });
}

function buildConcentration(
  items: readonly CommitmentExposureItem[],
  keyFn: (item: CommitmentExposureItem) => string,
  totalAmount: number,
): ConcentrationBucket[] {
  const map = new Map<string, { amount: number; count: number }>();
  for (const item of items) {
    const key = keyFn(item) || "Unknown";
    const prev = map.get(key) ?? { amount: 0, count: 0 };
    map.set(key, { amount: prev.amount + item.amount, count: prev.count + 1 });
  }
  return [...map.entries()]
    .map(([name, { amount, count }]) => ({
      name,
      amount,
      count,
      sharePct: totalAmount > 0 ? Math.round((amount / totalAmount) * 10000) / 100 : 0,
    }))
    .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name));
}

export function computeExposureSummary(
  items: readonly CommitmentExposureItem[],
  now = new Date(),
): ExposureSummary {
  const currentYear = now.getUTCFullYear();
  const currentMonth = now.getUTCMonth();

  let totalCapitalLocked = 0;
  let capitalAtRisk = 0;
  let dueThisMonth = 0;
  let deliveredVolumeKg = 0;
  let expectedVolumeKg = 0;
  const capitalByStatus: Record<string, number> = {};

  for (const item of items) {
    capitalByStatus[item.status] = (capitalByStatus[item.status] ?? 0) + item.amount;
    deliveredVolumeKg += item.deliveredVolumeKg;
    expectedVolumeKg += item.expectedVolumeKg;

    if (!TERMINAL_STATUSES.has(item.status)) {
      totalCapitalLocked += item.amount;
    }
    const deadline = new Date(item.deadlineIso);
    const isOverdue =
      !TERMINAL_STATUSES.has(item.status) && deadline.getTime() < now.getTime();
    if (AT_RISK_STATUSES.has(item.status) || isOverdue) {
      capitalAtRisk += item.amount;
    }
    if (
      !TERMINAL_STATUSES.has(item.status) &&
      deadline.getUTCFullYear() === currentYear &&
      deadline.getUTCMonth() === currentMonth
    ) {
      dueThisMonth += item.amount;
    }
  }

  const totalAll = items.reduce((sum, i) => sum + i.amount, 0);
  const fulfillmentPct =
    expectedVolumeKg > 0
      ? Math.round((deliveredVolumeKg / expectedVolumeKg) * 10000) / 100
      : 0;

  return {
    totalCapitalLocked,
    capitalAtRisk,
    dueThisMonth,
    capitalByStatus,
    deliveredVolumeKg,
    expectedVolumeKg,
    fulfillmentPct,
    concentrationByCrop: buildConcentration(items, (i) => i.crop, totalAll),
    concentrationByRegion: buildConcentration(items, (i) => i.region, totalAll),
    concentrationByCooperative: buildConcentration(items, (i) => i.cooperative, totalAll),
  };
}

function escapeCsvCell(value: string | number): string {
  const str = String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function exportExposureCsv(items: readonly CommitmentExposureItem[]): string {
  const headers = [
    "contract_id",
    "status",
    "amount",
    "crop",
    "region",
    "cooperative",
    "expected_volume_kg",
    "delivered_volume_kg",
    "deadline_iso",
  ];
  const rows = items.map((i) =>
    [
      i.contractId,
      i.status,
      i.amount,
      i.crop,
      i.region,
      i.cooperative,
      i.expectedVolumeKg,
      i.deliveredVolumeKg,
      i.deadlineIso,
    ]
      .map(escapeCsvCell)
      .join(","),
  );
  return [headers.join(","), ...rows].join("\n");
}
