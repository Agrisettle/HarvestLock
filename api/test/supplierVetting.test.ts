import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { buildServer } from "../src/server.js";
import { pool } from "../src/db/pool.js";
import { MemoryObjectStore } from "../src/objectStore.js";
import { hashVoucherCode } from "../src/db/vouchers.js";

const OPERATOR_KEY = "test-operator-key-0123456789abcdef";
let app: FastifyInstance;
const store = new MemoryObjectStore();
const createdContracts: string[] = [];

beforeAll(async () => {
  process.env.OPERATOR_API_KEY = OPERATOR_KEY;
  app = await buildServer({ objectStore: store });
});

afterAll(async () => {
  await app.close();
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (createdContracts.length > 0) {
    await pool.query("DELETE FROM commitments WHERE contract_id = ANY($1::text[])", [createdContracts]);
    createdContracts.length = 0;
  }
});

const operatorHeaders = { "x-operator-key": OPERATOR_KEY, "x-operator-actor": "op-vetter" };

async function seedVoucher(contractId?: string): Promise<{ code: string; voucherId: string }> {
  const contract = contractId ?? StrKey.encodeContract(randomBytes(32));
  const { rows: existing } = await pool.query<{ id: string }>(
    "SELECT id FROM voucher_batches WHERE contract_id = $1 AND tranche = 1",
    [contract],
  );
  let batchId = existing[0]?.id;
  if (!batchId) {
    const { rows: batches } = await pool.query<{ id: string }>(
      `INSERT INTO voucher_batches (contract_id, tranche, total_amount, released_amount)
       VALUES ($1, 1, 100000, 100000) RETURNING id`,
      [contract],
    );
    batchId = batches[0]!.id;
  }
  const code = randomBytes(8).toString("hex").toUpperCase();
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO vouchers (batch_id, code_hash, value, category, status, expires_at)
     VALUES ($1, $2, '100', 'seed', 'issued', now() + interval '30 days') RETURNING id`,
    [batchId, hashVoucherCode(code)],
  );
  return { code, voucherId: rows[0]!.id };
}

async function applySupplier(overrides: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: "POST",
    url: "/v1/suppliers/applications",
    payload: {
      name: `Supplier ${randomBytes(3).toString("hex")}`,
      category: "seed",
      regionCode: "NG-KN",
      stellarAddress: Keypair.random().publicKey(),
      ...overrides,
    },
  });
  return res;
}

describe("supplier onboarding and vetting workflow (#531)", () => {
  it("accepts an application with a valid Stellar address and hashed documents, rejecting a bad address", async () => {
    const bad = await applySupplier({ stellarAddress: "not-a-stellar-address" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().message).toMatch(/stellarAddress/i);

    const docBytes = Buffer.from("CAC business registration certificate");
    const res = await applySupplier({
      documents: [
        {
          documentType: "registration",
          fileName: "cac.pdf",
          mediaType: "application/pdf",
          contentBase64: docBytes.toString("base64"),
        },
      ],
    });
    expect(res.statusCode).toBe(201);
    const supplier = res.json();
    expect(supplier).toMatchObject({ status: "pending", active: false, region_code: "NG-KN" });
    const expectedHash = createHash("sha256").update(docBytes).digest("hex");
    expect(supplier.documents).toHaveLength(1);
    expect(supplier.documents[0]).toMatchObject({
      file_name: "cac.pdf",
      sha256: expectedHash,
      size_bytes: docBytes.length,
    });
    expect(store.objects.get(expectedHash)!.equals(docBytes)).toBe(true);
    expect(res.body).not.toContain(docBytes.toString("base64"));

    const more = Buffer.from("tax clearance");
    const upload = await app.inject({
      method: "POST",
      url: `/v1/suppliers/${supplier.id}/documents`,
      payload: {
        documents: [
          {
            documentType: "tax",
            fileName: "tax.txt",
            mediaType: "text/plain",
            contentBase64: more.toString("base64"),
          },
        ],
      },
    });
    expect(upload.statusCode).toBe(201);
    expect(upload.json().documents[0].sha256).toBe(createHash("sha256").update(more).digest("hex"));

    const fetched = await app.inject({ method: "GET", url: `/v1/suppliers/${supplier.id}` });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().documents).toHaveLength(2);
  });

  it("rejects redemptions by pending and suspended suppliers, and allows them after operator approval", async () => {
    const applied = await applySupplier();
    const supplierId = applied.json().id;

    const pendingVoucher = await seedVoucher();
    const pendingRes = await app.inject({
      method: "POST",
      url: `/v1/suppliers/${supplierId}/redemptions`,
      payload: { code: pendingVoucher.code, goodsDescription: "Maize seed" },
    });
    expect(pendingRes.statusCode).toBe(409);
    expect(pendingRes.json().message).toMatch(/not approved/i);

    const notOperator = await app.inject({
      method: "POST",
      url: `/v1/suppliers/${supplierId}/approve`,
      payload: {},
    });
    expect(notOperator.statusCode).toBe(403);

    const approved = await app.inject({
      method: "POST",
      url: `/v1/suppliers/${supplierId}/approve`,
      headers: operatorHeaders,
      payload: { notes: "documents verified" },
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({ status: "approved", active: true, reviewed_by: "op-vetter" });

    const okRes = await app.inject({
      method: "POST",
      url: `/v1/suppliers/${supplierId}/redemptions`,
      payload: { code: pendingVoucher.code, goodsDescription: "Maize seed" },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json().status).toBe("redeemed");

    const suspended = await app.inject({
      method: "POST",
      url: `/v1/suppliers/${supplierId}/suspend`,
      headers: operatorHeaders,
      payload: { reason: "substandard bags" },
    });
    expect(suspended.statusCode).toBe(200);
    expect(suspended.json()).toMatchObject({ status: "suspended", active: false, suspended_reason: "substandard bags" });

    const suspendedVoucher = await seedVoucher();
    const suspendedRes = await app.inject({
      method: "POST",
      url: `/v1/suppliers/${supplierId}/redemptions`,
      payload: { code: suspendedVoucher.code, goodsDescription: "Maize seed" },
    });
    expect(suspendedRes.statusCode).toBe(409);
    expect(suspendedRes.json().message).toMatch(/suspended/i);
  });

  it("enforces cooperative region restrictions and allow-lists on redemption", async () => {
    const cooperative = Keypair.random().publicKey();
    const contractId = StrKey.encodeContract(randomBytes(32));
    createdContracts.push(contractId);
    await pool.query(
      `INSERT INTO commitments
         (contract_id, buyer_address, cooperative_address, warehouse_address, token_address,
          total_amount, advance1_bps, advance2_bps, claim_window_secs, status)
       VALUES ($1, $2, $3, $4, $5, 1000, 1500, 2000, 3600, 'Advance1Released')`,
      [
        contractId,
        Keypair.random().publicKey(),
        cooperative,
        Keypair.random().publicKey(),
        StrKey.encodeContract(randomBytes(32)),
      ],
    );

    const applied = await applySupplier({ regionCode: "NG-KN" });
    const supplierId = applied.json().id;
    await app.inject({
      method: "POST",
      url: `/v1/suppliers/${supplierId}/approve`,
      headers: operatorHeaders,
      payload: {},
    });

    const setRegionPolicy = await app.inject({
      method: "PUT",
      url: `/v1/cooperatives/${cooperative}/supplier-policy`,
      headers: operatorHeaders,
      payload: { restrictToRegion: true, regionCode: "NG-KD" },
    });
    expect(setRegionPolicy.statusCode).toBe(200);
    expect(setRegionPolicy.json()).toMatchObject({ restrict_to_region: true, region_code: "NG-KD" });

    const wrongRegionVoucher = await seedVoucher(contractId);
    const wrongRegion = await app.inject({
      method: "POST",
      url: `/v1/suppliers/${supplierId}/redemptions`,
      payload: { code: wrongRegionVoucher.code, goodsDescription: "Seed" },
    });
    expect(wrongRegion.statusCode).toBe(409);
    expect(wrongRegion.json().message).toMatch(/region/i);

    await app.inject({
      method: "PUT",
      url: `/v1/cooperatives/${cooperative}/supplier-policy`,
      headers: operatorHeaders,
      payload: { restrictToRegion: true, regionCode: "NG-KN" },
    });
    const matchingRegionVoucher = await seedVoucher(contractId);
    const allowedRegion = await app.inject({
      method: "POST",
      url: `/v1/suppliers/${supplierId}/redemptions`,
      payload: { code: matchingRegionVoucher.code, goodsDescription: "Seed" },
    });
    expect(allowedRegion.statusCode).toBe(200);

    // An allow-list that excludes this supplier blocks redemption.
    const otherSupplier = await applySupplier();
    await app.inject({
      method: "POST",
      url: `/v1/suppliers/${otherSupplier.json().id}/approve`,
      headers: operatorHeaders,
      payload: {},
    });
    await app.inject({
      method: "PUT",
      url: `/v1/cooperatives/${cooperative}/supplier-policy`,
      headers: operatorHeaders,
      payload: { restrictToRegion: false, allowedSupplierIds: [otherSupplier.json().id] },
    });
    const blockedVoucher = await seedVoucher(contractId);
    const blocked = await app.inject({
      method: "POST",
      url: `/v1/suppliers/${supplierId}/redemptions`,
      payload: { code: blockedVoucher.code, goodsDescription: "Seed" },
    });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().message).toMatch(/allow-list/i);

    // Adding this supplier to the allow-list lets it redeem.
    await app.inject({
      method: "PUT",
      url: `/v1/cooperatives/${cooperative}/supplier-policy`,
      headers: operatorHeaders,
      payload: {
        restrictToRegion: false,
        allowedSupplierIds: [otherSupplier.json().id, supplierId],
      },
    });
    const allowlistedVoucher = await seedVoucher(contractId);
    const allowlisted = await app.inject({
      method: "POST",
      url: `/v1/suppliers/${supplierId}/redemptions`,
      payload: { code: allowlistedVoucher.code, goodsDescription: "Seed" },
    });
    expect(allowlisted.statusCode).toBe(200);

    // Unknown supplier ids in an allow-list are rejected up front.
    const invalidPolicy = await app.inject({
      method: "PUT",
      url: `/v1/cooperatives/${cooperative}/supplier-policy`,
      headers: operatorHeaders,
      payload: { restrictToRegion: false, allowedSupplierIds: [randomUUID().replace(/-/g, "-")] },
    });
    expect(invalidPolicy.statusCode).toBe(400);
  });
});
