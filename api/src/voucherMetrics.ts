/**
 * Voucher programme metrics (#530): redemption rate, time to redeem, leakage
 * indicators and supplier concentration. Pure calculation over the
 * aggregation rows produced by src/db/voucherMetrics.ts so the figures can
 * be hand-checked against fixtures without a database.
 *
 * No PII is returned: only aggregate voucher counts/values and supplier
 * business names/IDs.
 */

export interface VoucherStatusBucket {
  status: string;
  count: number;
  /** Total voucher value in the smallest unit, as an integer string. */
  value: string;
}

export interface SupplierConcentrationRow {
  supplierId: string;
  supplierName: string;
  redemptionCount: number;
  redemptionValue: string;
}

export interface VoucherMetricsSource {
  statuses: VoucherStatusBucket[];
  timeToRedeem: {
    sampleSize: number;
    averageHours: number | null;
    medianHours: number | null;
  };
  suppliers: SupplierConcentrationRow[];
}

export interface SupplierConcentrationEntry {
  supplierId: string;
  supplierName: string;
  redemptionCount: number;
  redemptionValue: string;
  shareOfRedemptions: number;
  shareOfRedeemedValue: number;
}

export interface VoucherMetrics {
  generatedAt: string;
  issuedCount: number;
  issuedValue: string;
  redeemedCount: number;
  redeemedValue: string;
  expiredCount: number;
  expiredValue: string;
  voidCount: number;
  voidValue: string;
  redemptionRate: number;
  redemptionRateByValue: number;
  timeToRedeem: {
    sampleSize: number;
    averageHours: number | null;
    averageDays: number | null;
    medianHours: number | null;
  };
  leakage: {
    expiredCount: number;
    expiredValue: string;
    expiredRate: number;
    expiredValueRate: number;
    voidCount: number;
    voidValue: string;
    voidRate: number;
    returnedValue: string;
    returnedValueRate: number;
  };
  supplierConcentration: {
    supplierCount: number;
    redemptionCount: number;
    topSupplierShare: number;
    topSupplierValueShare: number;
    /** Herfindahl-Hirschman Index on redemption counts, 0 (many equal) to 1 (one supplier). */
    hhi: number;
    hhiByValue: number;
    topSuppliers: SupplierConcentrationEntry[];
  };
}

const rate = (num: number, den: number) => (den <= 0 ? 0 : Number((num / den).toFixed(6)));
const sumValues = (rows: { value: string }[]) => rows.reduce((sum, row) => sum + BigInt(row.value), 0n);

export function computeVoucherMetrics(source: VoucherMetricsSource, nowIso = new Date().toISOString()): VoucherMetrics {
  const find = (status: string) => source.statuses.find((row) => row.status === status);
  const issuedCount = source.statuses.reduce((sum, row) => sum + row.count, 0);
  const issuedValueBig = sumValues(source.statuses);
  const issuedValue = issuedValueBig.toString();

  const redeemed = find("redeemed");
  const expired = find("expired");
  const voided = find("void");
  const redeemedCount = redeemed?.count ?? 0;
  const redeemedValueBig = redeemed ? BigInt(redeemed.value) : 0n;
  const expiredCount = expired?.count ?? 0;
  const expiredValueBig = expired ? BigInt(expired.value) : 0n;
  const voidCount = voided?.count ?? 0;
  const voidValueBig = voided ? BigInt(voided.value) : 0n;
  const returnedValueBig = expiredValueBig + voidValueBig;

  const suppliers = [...source.suppliers].sort(
    (a, b) =>
      b.redemptionCount - a.redemptionCount ||
      (BigInt(b.redemptionValue) > BigInt(a.redemptionValue) ? 1 : BigInt(b.redemptionValue) < BigInt(a.redemptionValue) ? -1 : 0) ||
      a.supplierId.localeCompare(b.supplierId),
  );
  const totalRedemptionCount = suppliers.reduce((sum, row) => sum + row.redemptionCount, 0);
  const totalRedemptionValueBig = suppliers.reduce((sum, row) => sum + BigInt(row.redemptionValue), 0n);
  const countShares = suppliers.map((row) => (totalRedemptionCount <= 0 ? 0 : row.redemptionCount / totalRedemptionCount));
  const valueShares = suppliers.map((row) =>
    totalRedemptionValueBig <= 0n ? 0 : Number(row.redemptionValue) / Number(totalRedemptionValueBig),
  );
  const hhi = Number(countShares.reduce((sum, share) => sum + share * share, 0).toFixed(6));
  const hhiByValue = Number(valueShares.reduce((sum, share) => sum + share * share, 0).toFixed(6));
  const topSuppliers: SupplierConcentrationEntry[] = suppliers.slice(0, 5).map((row, index) => ({
    supplierId: row.supplierId,
    supplierName: row.supplierName,
    redemptionCount: row.redemptionCount,
    redemptionValue: row.redemptionValue,
    shareOfRedemptions: rate(row.redemptionCount, totalRedemptionCount),
    shareOfRedeemedValue: totalRedemptionValueBig <= 0n
      ? 0
      : Number((Number(row.redemptionValue) / Number(totalRedemptionValueBig)).toFixed(6)),
  }));

  return {
    generatedAt: nowIso,
    issuedCount,
    issuedValue,
    redeemedCount,
    redeemedValue: redeemedValueBig.toString(),
    expiredCount,
    expiredValue: expiredValueBig.toString(),
    voidCount,
    voidValue: voidValueBig.toString(),
    redemptionRate: rate(redeemedCount, issuedCount),
    redemptionRateByValue: rate(Number(redeemedValueBig), Number(issuedValueBig)),
    timeToRedeem: {
      sampleSize: source.timeToRedeem.sampleSize,
      averageHours: source.timeToRedeem.averageHours,
      averageDays:
        source.timeToRedeem.averageHours === null
          ? null
          : Number((source.timeToRedeem.averageHours / 24).toFixed(3)),
      medianHours: source.timeToRedeem.medianHours,
    },
    leakage: {
      expiredCount,
      expiredValue: expiredValueBig.toString(),
      expiredRate: rate(expiredCount, issuedCount),
      expiredValueRate: rate(Number(expiredValueBig), Number(issuedValueBig)),
      voidCount,
      voidValue: voidValueBig.toString(),
      voidRate: rate(voidCount, issuedCount),
      returnedValue: returnedValueBig.toString(),
      returnedValueRate: rate(Number(returnedValueBig), Number(issuedValueBig)),
    },
    supplierConcentration: {
      supplierCount: suppliers.length,
      redemptionCount: totalRedemptionCount,
      topSupplierShare: countShares.length ? Number(Math.max(...countShares).toFixed(6)) : 0,
      topSupplierValueShare: valueShares.length ? Number(Math.max(...valueShares).toFixed(6)) : 0,
      hhi,
      hhiByValue,
      topSuppliers,
    },
  };
}
