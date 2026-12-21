import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { buildServer } from "../src/server.js";
import { pool } from "../src/db/pool.js";
import { MemoryObjectStore } from "../src/objectStore.js";
import * as txModule from "../src/stellar/tx.js";

const OPERATOR_KEY = "test-operator-key-0123456789abcdef";
let app: FastifyInstance;
const store = new MemoryObjectStore();

beforeAll(async () => {
  process.env.OPERATOR_API_KEY = OPERATOR_KEY;
  app = await buildServer({ objectStore: store });
});

afterAll(async () => {
  await app.close();
});

const createdContracts: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  if (createdContracts.length > 0) {
    await pool.query("DELETE FROM commitments WHERE contract_id = ANY($1::text[])", [createdContracts]);
    createdContracts.length = 0;
  }
});

async function seedCommitment(gradePriceBps: number[] = [10_000, 9_000, 7_500]): Promise<string> {
  const contractId = StrKey.encodeContract(randomBytes(32));
  createdContracts.push(contractId);
  await pool.query(
    `INSERT INTO commitments
       (contract_id, buyer_address, cooperative_address, warehouse_address, token_address,
        total_amount, advance1_bps, advance2_bps, claim_window_secs, status, grade_price_bps)
     VALUES ($1, $2, $3, $4, $5, 1000, 1500, 2000, 3600, 'ReadyForDelivery', $6::jsonb)`,
    [
      contractId,
      Keypair.random().publicKey(),
      Keypair.random().publicKey(),
      Keypair.random().publicKey(),
      StrKey.encodeContract(randomBytes(32)),
      JSON.stringify(gradePriceBps),
    ],
  );
  return contractId;
}

function lotPayload(overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: `intake-${randomBytes(8).toString("hex")}`,
    crop: "Maize",
    gradeIndex: 0,
    moisturePct: 13.5,
    bagWeightsKg: [50, 50, 50],
    ...overrides,
  };
}

async function createLot(overrides: Record<string, unknown> = {}) {
  const res = await app.inject({ method: "POST", url: "/v1/lots", payload: lotPayload(overrides) });
  expect(res.statusCode, res.body).toBe(201);
  return res.json();
}

describe("warehouse lot receipt intake lifecycle (#532)", () => {
  it("validates a lot's grade against the commitment's grade table", async () => {
    const contractId = await seedCommitment([10_000, 9_000, 7_500]);
    const bad = await app.inject({
      method: "POST",
      url: "/v1/lots",
      payload: lotPayload({ contractId, gradeIndex: 3 }),
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().message).toMatch(/grade/i);

    const good = await app.inject({
      method: "POST",
      url: "/v1/lots",
      payload: lotPayload({ contractId, gradeIndex: 1 }),
    });
    expect(good.statusCode).toBe(201);
    expect(good.json()).toMatchObject({
      status: "draft",
      chainState: "unregistered",
      gradeIndex: 1,
      receiptId: expect.stringMatching(/^RCPT-/),
      weightKg: 150,
      bagCount: 3,
    });
  });

  it("amends only draft lots and re-validates grade; confirm is idempotent and locks amendments", async () => {
    const contractId = await seedCommitment();
    const lot = await createLot({ contractId, gradeIndex: 0 });

    const amended = await app.inject({
      method: "PATCH",
      url: `/v1/lots/${lot.id}`,
      payload: { gradeIndex: 2, weightKg: 750, bagCount: 15, moisturePct: 12.25 },
    });
    expect(amended.statusCode).toBe(200);
    expect(amended.json()).toMatchObject({
      gradeIndex: 2,
      weightKg: 750,
      bagCount: 15,
      moisturePct: 12.25,
      status: "draft",
    });
    expect(amended.json().amendedAt).toBeTruthy();

    // Alias route and grade validation on amend.
    const badGrade = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/amend`,
      payload: { gradeIndex: 3 },
    });
    expect(badGrade.statusCode).toBe(400);
    expect(badGrade.json().message).toMatch(/grade/i);

    const warehouse = Keypair.random();
    const confirmed = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/confirm`,
      payload: { confirmedBy: warehouse.publicKey() },
    });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toMatchObject({
      status: "confirmed",
      receiptId: lot.receiptId,
      confirmedBy: warehouse.publicKey(),
    });
    expect(confirmed.json().confirmedAt).toBeTruthy();

    const confirmedAgain = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/confirm`,
      payload: {},
    });
    expect(confirmedAgain.statusCode).toBe(200);
    expect(confirmedAgain.json().receiptId).toBe(lot.receiptId);

    const afterConfirm = await app.inject({
      method: "PATCH",
      url: `/v1/lots/${lot.id}`,
      payload: { weightKg: 800 },
    });
    expect(afterConfirm.statusCode).toBe(409);
    expect(afterConfirm.json().message).toMatch(/draft/i);
  });

  it("voids a lot only with a reason and makes it immutable", async () => {
    const lot = await createLot();
    const noReason = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/void`,
      payload: {},
    });
    expect(noReason.statusCode).toBe(400);
    expect(noReason.json().message).toMatch(/reason/i);

    const voided = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/void`,
      payload: { reason: "wrong weight recorded" },
    });
    expect(voided.statusCode).toBe(200);
    expect(voided.json()).toMatchObject({
      status: "void",
      voidReason: "wrong weight recorded",
    });
    expect(voided.json().voidedAt).toBeTruthy();

    expect((await app.inject({ method: "PATCH", url: `/v1/lots/${lot.id}`, payload: { weightKg: 10 } })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: `/v1/lots/${lot.id}/confirm`, payload: {} })).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: `/v1/lots/${lot.id}/void`, payload: { reason: "again" } })).statusCode).toBe(409);
  });

  it("builds the receipt-registry register_lot XDR and requires a configured registry and confirmed lot", async () => {
    const contractId = await seedCommitment();
    const warehouse = Keypair.random();
    const registry = StrKey.encodeContract(randomBytes(32));
    const lot = await createLot({ contractId, warehouseAddress: warehouse.publicKey() });

    const unconfirmed = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/tx/register`,
      payload: { sourcePublicKey: warehouse.publicKey() },
    });
    expect(unconfirmed.statusCode).toBe(409);

    await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/confirm`,
      payload: { confirmedBy: warehouse.publicKey() },
    });

    const oldRegistry = process.env.RECEIPT_REGISTRY_CONTRACT_ID;
    delete process.env.RECEIPT_REGISTRY_CONTRACT_ID;
    try {
      const notConfigured = await app.inject({
        method: "POST",
        url: `/v1/lots/${lot.id}/tx/register`,
        payload: { sourcePublicKey: warehouse.publicKey() },
      });
      expect(notConfigured.statusCode).toBe(503);

      process.env.RECEIPT_REGISTRY_CONTRACT_ID = registry;
      const buildSpy = vi.spyOn(txModule, "buildInvokeTransaction").mockResolvedValue("UNSIGNED_REGISTER_XDR");
      const res = await app.inject({
        method: "POST",
        url: `/v1/lots/${lot.id}/tx/register`,
        payload: { sourcePublicKey: warehouse.publicKey() },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        xdr: "UNSIGNED_REGISTER_XDR",
        contractId: registry,
        receiptId: lot.receiptId,
        method: "register_lot",
      });
      expect(buildSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          contractId: registry,
          method: "register_lot",
          sourcePublicKey: warehouse.publicKey(),
        }),
      );
      const callArgs = buildSpy.mock.calls[0]![0].args;
      expect(callArgs).toHaveLength(9);

      const badKey = await app.inject({
        method: "POST",
        url: `/v1/lots/${lot.id}/tx/register`,
        payload: { sourcePublicKey: "not-a-key" },
      });
      expect(badKey.statusCode).toBe(400);
    } finally {
      if (oldRegistry === undefined) delete process.env.RECEIPT_REGISTRY_CONTRACT_ID;
      else process.env.RECEIPT_REGISTRY_CONTRACT_ID = oldRegistry;
    }
  });

  it("mirrors chain events idempotently and records the event history", async () => {
    const lot = await createLot();
    await app.inject({ method: "POST", url: `/v1/lots/${lot.id}/confirm`, payload: {} });
    const txHash = "a".repeat(64);
    const headers = { "x-operator-key": OPERATOR_KEY };

    const denied = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/chain-events`,
      payload: { type: "registered", txHash },
    });
    expect(denied.statusCode).toBe(403);

    const badType = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/chain-events`,
      headers,
      payload: { type: "melted", txHash },
    });
    expect(badType.statusCode).toBe(400);

    const badHash = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/chain-events`,
      headers,
      payload: { type: "registered", txHash: "not-hex" },
    });
    expect(badHash.statusCode).toBe(400);

    const registered = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/chain-events`,
      headers,
      payload: { type: "registered", txHash, receiptId: lot.receiptId },
    });
    expect(registered.statusCode).toBe(200);
    expect(registered.json()).toMatchObject({
      chainState: "registered",
      chainTxHash: txHash,
      chainReceiptId: lot.receiptId,
    });

    // Replaying the same event is a no-op (idempotent), not a duplicate row.
    const replay = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/chain-events`,
      headers,
      payload: { type: "registered", txHash, receiptId: lot.receiptId },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().chainState).toBe("registered");

    const voidedHash = "b".repeat(64);
    const voided = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/chain-events`,
      headers,
      payload: { type: "voided", txHash: voidedHash, reason: "double pledged" },
    });
    expect(voided.statusCode).toBe(200);
    expect(voided.json()).toMatchObject({
      status: "void",
      chainState: "voided",
      voidReason: "double pledged",
    });

    const history = await app.inject({ method: "GET", url: `/v1/lots/${lot.id}/chain-events` });
    expect(history.statusCode).toBe(200);
    expect(history.json()).toHaveLength(2);
    expect(history.json().map((e: { type: string }) => e.type)).toEqual(["registered", "voided"]);
  });
});
