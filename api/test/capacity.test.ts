import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Keypair } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { buildServer } from "../src/server.js";
import * as txModule from "../src/stellar/tx.js";
import { pool } from "../src/db/pool.js";

const FAKE_CONTRACT_ID = "CBCEGSHJYB7MKQ7BMWM62LXW4SV2NWNLEYJT6GLGZS3EIV7LO73AZPJI";

let app: FastifyInstance;
const createdCoops = new Set<string>();

beforeAll(async () => {
  app = await buildServer();
});

afterAll(async () => {
  await app.close();
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const coop of createdCoops) {
    await pool.query(`DELETE FROM commitments WHERE cooperative_address = $1`, [coop]);
    await pool.query(`DELETE FROM cooperative_capacities WHERE cooperative_address = $1`, [coop]);
  }
  await pool.query(`DELETE FROM commitments WHERE contract_id = $1`, [FAKE_CONTRACT_ID]);
  await pool.query(`DELETE FROM contract_events WHERE contract_id = $1`, [FAKE_CONTRACT_ID]);
  createdCoops.clear();
});

function randomKey() {
  return Keypair.random().publicKey();
}

function initializePayload(cooperative: string, buyer: string, warehouse: string, contractedQuantity: number) {
  return {
    buyer,
    cooperative,
    warehouseOperator: warehouse,
    token: FAKE_CONTRACT_ID,
    totalAmount: "1000000000",
    advance1Bps: 1500,
    advance2Bps: 2000,
    claimWindowSecs: "3600",
    remainderWindowSecs: String(60 * 60 * 24 * 7),
    deliveryWindowSecs: String(60 * 60 * 24 * 120),
    contractedQuantity,
    gradePriceBps: [10_000],
    sourcePublicKey: buyer,
  };
}

async function seedCommitment(cooperative: string, contractedQuantity: number, status = "Locked") {
  await pool.query(
    `INSERT INTO commitments
       (contract_id, buyer_address, cooperative_address, warehouse_address, token_address,
        total_amount, advance1_bps, advance2_bps, claim_window_secs, contracted_quantity, status)
     VALUES ($1, $2, $3, $4, $5, 1000000000, 1500, 2000, 3600, $6, $7)`,
    [`C${randomBytes(16).toString("hex").toUpperCase()}`, randomKey(), cooperative, randomKey(), FAKE_CONTRACT_ID, contractedQuantity, status],
  );
}

describe("cooperative capacity guard (#537)", () => {
  it("reports committed, pending and projected quantity and flags near/exceeded capacity", async () => {
    const coop = randomKey();
    createdCoops.add(coop);

    const put = await app.inject({
      method: "PUT",
      url: `/v1/cooperatives/${coop}/capacity`,
      payload: { capacityQuantity: "1000" },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().capacity_quantity).toBe("1000");

    await seedCommitment(coop, 600);

    const near = await app.inject({
      method: "GET",
      url: `/v1/cooperatives/${coop}/capacity?pendingQuantity=200`,
    });
    expect(near.statusCode).toBe(200);
    expect(near.json()).toMatchObject({
      capacityQuantity: "1000",
      committedQuantity: "600",
      pendingQuantity: "200",
      projectedQuantity: "800",
      utilizationBps: 8000,
      nearCapacity: true,
      exceedsCapacity: false,
    });

    const over = await app.inject({
      method: "GET",
      url: `/v1/cooperatives/${coop}/capacity?pendingQuantity=500`,
    });
    expect(over.json()).toMatchObject({
      projectedQuantity: "1100",
      nearCapacity: true,
      exceedsCapacity: true,
    });

    // Terminal commitments no longer count toward active exposure.
    await pool.query(`UPDATE commitments SET status = 'Settled' WHERE cooperative_address = $1`, [coop]);
    const settled = await app.inject({ method: "GET", url: `/v1/cooperatives/${coop}/capacity` });
    expect(settled.json().committedQuantity).toBe("0");
    expect(settled.json().nearCapacity).toBe(false);
  });

  it("blocks initialize when the new commitment would double-pledge above declared capacity", async () => {
    const coop = randomKey();
    const buyer = randomKey();
    const warehouse = randomKey();
    createdCoops.add(coop);

    await app.inject({
      method: "PUT",
      url: `/v1/cooperatives/${coop}/capacity`,
      payload: { capacityQuantity: "1000" },
    });
    await seedCommitment(coop, 600);

    const buildInvoke = vi.spyOn(txModule, "buildInvokeTransaction").mockResolvedValue("FAKE-UNSIGNED-XDR");

    const rejected = await app.inject({
      method: "POST",
      url: `/v1/commitments/${FAKE_CONTRACT_ID}/tx/initialize`,
      payload: initializePayload(coop, buyer, warehouse, 500),
    });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json().message).toMatch(/double-pledging guard/i);
    expect(rejected.json().message).toMatch(/600/);
    expect(rejected.json().message).toMatch(/1000/);
    expect(buildInvoke).not.toHaveBeenCalled();

    const allowed = await app.inject({
      method: "POST",
      url: `/v1/commitments/${FAKE_CONTRACT_ID}/tx/initialize`,
      payload: initializePayload(coop, buyer, warehouse, 400),
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toEqual({ xdr: "FAKE-UNSIGNED-XDR" });
    expect(buildInvoke).toHaveBeenCalledTimes(1);
  });

  it("does not enforce a cap when the cooperative has not declared capacity", async () => {
    const coop = randomKey();
    const buyer = randomKey();
    const warehouse = randomKey();
    createdCoops.add(coop);
    const buildInvoke = vi.spyOn(txModule, "buildInvokeTransaction").mockResolvedValue("FAKE-UNSIGNED-XDR");

    const res = await app.inject({
      method: "POST",
      url: `/v1/commitments/${FAKE_CONTRACT_ID}/tx/initialize`,
      payload: initializePayload(coop, buyer, warehouse, 500),
    });
    expect(res.statusCode).toBe(200);
    expect(buildInvoke).toHaveBeenCalledTimes(1);

    const status = await app.inject({ method: "GET", url: `/v1/cooperatives/${coop}/capacity` });
    expect(status.json()).toMatchObject({ capacityQuantity: null, nearCapacity: false, exceedsCapacity: false });
  });
});
