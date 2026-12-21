import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { buildServer } from "../src/server.js";
import { pool } from "../src/db/pool.js";
import { computeVoucherMetrics } from "../src/voucherMetrics.js";

let app: FastifyInstance;

async function clearVoucherTables() {
  await pool.query("DELETE FROM voucher_returns");
  await pool.query("DELETE FROM voucher_redemptions");
  await pool.query("DELETE FROM supplier_payments");
  await pool.query("DELETE FROM voucher_election_changes");
  await pool.query("DELETE FROM voucher_elections");
  await pool.query("DELETE FROM vouchers");
  await pool.query("DELETE FROM voucher_batches");
  await pool.query("DELETE FROM supplier_documents");
  await pool.query("DELETE FROM cooperative_allowed_suppliers");
  await pool.query("DELETE FROM cooperative_supplier_policies");
  await pool.query("DELETE FROM voucher_suppliers");
}

beforeAll(async () => {
  app = await buildServer();
});

afterAll(async () => {
  await clearVoucherTables();
  await app.close();
});

beforeEach(async () => {
  await clearVoucherTables();
});

describe("voucher programme metrics computation (#530)", () => {
  it("matches hand-computed redemption, time-to-redeem, leakage and concentration values", () => {
    const metrics = computeVoucherMetrics(
      {
        statuses: [
          { status: "issued", count: 2, value: "200" },
          { status: "redeemed", count: 6, value: "600" },
          { status: "expired", count: 1, value: "100" },
          { status: "void", count: 1, value: "100" },
        ],
        timeToRedeem: { sampleSize: 6, averageHours: 12, medianHours: 10 },
        suppliers: [
          { supplierId: "s-a", supplierName: "Alpha", redemptionCount: 4, redemptionValue: "400" },
          { supplierId: "s-b", supplierName: "Beta", redemptionCount: 2, redemptionValue: "200" },
        ],
      },
      "2026-12-21T00:00:00.000Z",
    );

    expect(metrics.issuedCount).toBe(10);
    expect(metrics.issuedValue).toBe("1000");
    expect(metrics.redeemedCount).toBe(6);
    expect(metrics.redeemedValue).toBe("600");
    expect(metrics.redemptionRate).toBe(0.6);
    expect(metrics.redemptionRateByValue).toBe(0.6);
    expect(metrics.timeToRedeem).toMatchObject({ sampleSize: 6, averageHours: 12, averageDays: 0.5, medianHours: 10 });
    expect(metrics.leakage).toMatchObject({
      expiredCount: 1,
      expiredValue: "100",
      expiredRate: 0.1,
      expiredValueRate: 0.1,
      voidCount: 1,
      voidValue: "100",
      voidRate: 0.1,
      returnedValue: "200",
      returnedValueRate: 0.2,
    });
    expect(metrics.supplierConcentration.supplierCount).toBe(2);
    expect(metrics.supplierConcentration.redemptionCount).toBe(6);
    expect(metrics.supplierConcentration.topSupplierShare).toBeCloseTo(0.666667, 6);
    expect(metrics.supplierConcentration.topSupplierValueShare).toBeCloseTo(0.666667, 6);
    expect(metrics.supplierConcentration.hhi).toBeCloseTo(5 / 9, 6);
    expect(metrics.supplierConcentration.hhiByValue).toBeCloseTo(5 / 9, 6);
    expect(metrics.supplierConcentration.topSuppliers[0]).toMatchObject({
      supplierId: "s-a",
      supplierName: "Alpha",
      redemptionCount: 4,
      shareOfRedemptions: 0.666667,
    });
  });

  it("handles an empty programme without dividing by zero", () => {
    const metrics = computeVoucherMetrics({
      statuses: [],
      timeToRedeem: { sampleSize: 0, averageHours: null, medianHours: null },
      suppliers: [],
    });
    expect(metrics.issuedCount).toBe(0);
    expect(metrics.redemptionRate).toBe(0);
    expect(metrics.leakage.expiredRate).toBe(0);
    expect(metrics.supplierConcentration.hhi).toBe(0);
    expect(metrics.timeToRedeem.averageDays).toBeNull();
  });
});

describe("GET /metrics/vouchers (#530)", () => {
  it("returns aggregate metrics from database fixtures that match hand-computed values", async () => {
    const contractId = `C${randomBytes(16).toString("hex").toUpperCase()}`;
    const { rows: batches } = await pool.query<{ id: string }>(
      `INSERT INTO voucher_batches (contract_id, tranche, total_amount, released_amount)
       VALUES ($1, 1, 1000, 1000) RETURNING id`,
      [contractId],
    );
    const batchId = batches[0]!.id;

    const { rows: suppliers } = await pool.query<{ id: string; name: string }>(
      `INSERT INTO voucher_suppliers (name, category, status, active)
       VALUES ('Alpha Seeds', 'seed', 'approved', true), ('Beta Fertiliser', 'fertiliser', 'approved', true)
       RETURNING id, name`,
    );
    const alphaId = suppliers.find((s) => s.name === "Alpha Seeds")!.id;
    const betaId = suppliers.find((s) => s.name === "Beta Fertiliser")!.id;

    async function voucher(
      status: string,
      value: string,
      createdAt: string,
      redeemedAt?: string,
      supplierId?: string,
    ): Promise<void> {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO vouchers (batch_id, code_hash, value, category, status, expires_at, created_at)
         VALUES ($1, $2, $3, 'seed', $4, '2027-01-01T00:00:00Z', $5) RETURNING id`,
        [batchId, randomBytes(32).toString("hex"), value, status, createdAt],
      );
      if (redeemedAt && supplierId) {
        await pool.query(
          `INSERT INTO voucher_redemptions (voucher_id, supplier_id, goods_description, redeemed_at)
           VALUES ($1, $2, 'inputs', $3)`,
          [rows[0]!.id, supplierId, redeemedAt],
        );
      }
    }

    // 2 issued (200), 4 redeemed (400), 1 expired (100), 1 void (100).
    await voucher("issued", "100", "2026-01-01T00:00:00Z");
    await voucher("issued", "100", "2026-01-01T00:00:00Z");
    // Redeemed time-to-redeem: 2h, 4h, 6h (Alpha), 12h (Beta) -> avg 6h, median 5h.
    await voucher("redeemed", "100", "2026-01-01T00:00:00Z", "2026-01-01T02:00:00Z", alphaId);
    await voucher("redeemed", "100", "2026-01-01T00:00:00Z", "2026-01-01T04:00:00Z", alphaId);
    await voucher("redeemed", "100", "2026-01-01T00:00:00Z", "2026-01-01T06:00:00Z", alphaId);
    await voucher("redeemed", "100", "2026-01-01T00:00:00Z", "2026-01-01T12:00:00Z", betaId);
    await voucher("expired", "100", "2026-01-01T00:00:00Z");
    await voucher("void", "100", "2026-01-01T00:00:00Z");

    const res = await app.inject({ method: "GET", url: "/v1/metrics/vouchers" });
    expect(res.statusCode).toBe(200);
    const body = res.json();

    expect(body).toMatchObject({
      issuedCount: 8,
      issuedValue: "800",
      redeemedCount: 4,
      redeemedValue: "400",
      redemptionRate: 0.5,
      redemptionRateByValue: 0.5,
      timeToRedeem: { sampleSize: 4, averageHours: 6, medianHours: 5 },
      leakage: {
        expiredCount: 1,
        expiredValue: "100",
        expiredRate: 0.125,
        expiredValueRate: 0.125,
        voidCount: 1,
        voidValue: "100",
        voidRate: 0.125,
        returnedValue: "200",
        returnedValueRate: 0.25,
      },
      supplierConcentration: {
        supplierCount: 2,
        redemptionCount: 4,
        topSupplierShare: 0.75,
        topSupplierValueShare: 0.75,
        hhi: 0.625,
        hhiByValue: 0.625,
      },
    });
    expect(body.supplierConcentration.topSuppliers[0]).toMatchObject({
      supplierId: alphaId,
      supplierName: "Alpha Seeds",
      redemptionCount: 3,
      redemptionValue: "300",
      shareOfRedemptions: 0.75,
    });
    // No PII: no member hashes or phone numbers anywhere in the payload.
    expect(res.body).not.toMatch(/member_hash|memberHash|phone/i);
  });
});
