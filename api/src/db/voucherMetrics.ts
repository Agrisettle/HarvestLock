import { pool } from "./pool.js";
import { computeVoucherMetrics, type VoucherMetrics, type VoucherMetricsSource } from "../voucherMetrics.js";

/**
 * Aggregate voucher rows with SQL (GROUP BY / avg / percentile) and turn
 * them into programme metrics (#530). No member hashes or phone numbers are
 * read or returned.
 */
export async function loadVoucherMetrics(nowIso = new Date().toISOString()): Promise<VoucherMetrics> {
  const statusRes = await pool.query<{ status: string; count: string; value: string }>(
    `SELECT status, count(*)::int AS count, COALESCE(sum(value), 0)::text AS value
     FROM vouchers
     GROUP BY status`,
  );

  const timeRes = await pool.query<{
    sample_size: string;
    average_hours: string | null;
    median_hours: string | null;
  }>(
    `SELECT count(*)::int AS sample_size,
            avg(EXTRACT(EPOCH FROM (r.redeemed_at - v.created_at)) / 3600)::text AS average_hours,
            percentile_cont(0.5) WITHIN GROUP (
              ORDER BY EXTRACT(EPOCH FROM (r.redeemed_at - v.created_at)) / 3600
            )::text AS median_hours
     FROM vouchers v
     JOIN voucher_redemptions r ON r.voucher_id = v.id
     WHERE v.status = 'redeemed'`,
  );

  const supplierRes = await pool.query<{
    supplier_id: string;
    supplier_name: string;
    redemption_count: string;
    redemption_value: string;
  }>(
    `SELECT s.id AS supplier_id,
            s.name AS supplier_name,
            count(*)::int AS redemption_count,
            COALESCE(sum(v.value), 0)::text AS redemption_value
     FROM voucher_redemptions r
     JOIN vouchers v ON v.id = r.voucher_id
     JOIN voucher_suppliers s ON s.id = r.supplier_id
     GROUP BY s.id, s.name
     ORDER BY count(*) DESC, s.id ASC`,
  );

  const timeRow = timeRes.rows[0];
  const source: VoucherMetricsSource = {
    statuses: statusRes.rows.map((row) => ({
      status: row.status,
      count: Number(row.count),
      value: row.value,
    })),
    timeToRedeem: {
      sampleSize: Number(timeRow?.sample_size ?? 0),
      averageHours: timeRow?.average_hours === null || timeRow?.average_hours === undefined
        ? null
        : Number(Number(timeRow.average_hours).toFixed(3)),
      medianHours: timeRow?.median_hours === null || timeRow?.median_hours === undefined
        ? null
        : Number(Number(timeRow.median_hours).toFixed(3)),
    },
    suppliers: supplierRes.rows.map((row) => ({
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      redemptionCount: Number(row.redemption_count),
      redemptionValue: row.redemption_value,
    })),
  };
  return computeVoucherMetrics(source, nowIso);
}
