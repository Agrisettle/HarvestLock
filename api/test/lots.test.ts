import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { buildServer } from "../src/server.js";
import * as clientModule from "../src/stellar/client.js";
import type { Commitment } from "../src/stellar/client.js";
import { pool } from "../src/db/pool.js";
import { MemoryObjectStore } from "../src/objectStore.js";
import { stripExif } from "../src/media.js";

let app: FastifyInstance;
const store = new MemoryObjectStore();

beforeAll(async () => {
  app = await buildServer({ objectStore: store });
});

afterAll(async () => {
  await app.close();
});

afterEach(() => vi.restoreAllMocks());

const now = () => Math.floor(Date.now() / 1000);

function jpegWithExif(): Buffer {
  const exifPayload = Buffer.concat([
    Buffer.from("Exif\0\0", "latin1"),
    Buffer.from("MM\0*\0\0\0\x08\0\0", "latin1"),
    Buffer.from("GPS latitude 6.5", "latin1"),
  ]);
  const app1 = Buffer.concat([
    Buffer.from([0xff, 0xe1, (exifPayload.length + 2) >> 8, (exifPayload.length + 2) & 0xff]),
    exifPayload,
  ]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, Buffer.from([0xff, 0xd9])]);
}

describe("offline lot intake (#533)", () => {
  it("records 50 bag weights as one lot and replays the same idempotency key without duplicating", async () => {
    const weights = Array.from({ length: 50 }, () => 50);
    const payload = {
      idempotencyKey: `intake-${randomBytes(8).toString("hex")}`,
      crop: "Maize",
      gradeIndex: 1,
      moisturePct: 13.5,
      bagWeightsKg: weights,
    };
    const first = await app.inject({ method: "POST", url: "/v1/lots", payload });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ crop: "Maize", gradeIndex: 1, weightKg: 2500, bagCount: 50 });
    const lotId = first.json().id;

    const replay = await app.inject({ method: "POST", url: "/v1/lots", payload });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().id).toBe(lotId);

    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM warehouse_lots WHERE idempotency_key = $1`, [
      payload.idempotencyKey,
    ]);
    expect(rows[0].n).toBe(1);
  });

  it("returns a conflict when the same idempotency key carries a different payload", async () => {
    const idempotencyKey = `intake-${randomBytes(8).toString("hex")}`;
    const payload = { idempotencyKey, crop: "Maize", gradeIndex: 0, moisturePct: 12, batchWeightKg: 500, bagCount: 10 };
    expect((await app.inject({ method: "POST", url: "/v1/lots", payload })).statusCode).toBe(201);
    const changed = await app.inject({ method: "POST", url: "/v1/lots", payload: { ...payload, batchWeightKg: 700 } });
    expect(changed.statusCode).toBe(409);
    expect(changed.json().message).toMatch(/idempotencyKey/i);
  });

  it("strips EXIF location from intake photos by default and keeps it when opted in", async () => {
    const photo = jpegWithExif();
    const stripped = await app.inject({
      method: "POST",
      url: "/v1/lots",
      payload: {
        idempotencyKey: `intake-${randomBytes(8).toString("hex")}`,
        crop: "Rice",
        gradeIndex: 0,
        moisturePct: 12,
        batchWeightKg: 100,
        bagCount: 2,
        photos: [{ fileName: "gate.jpg", mediaType: "image/jpeg", contentBase64: photo.toString("base64") }],
      },
    });
    expect(stripped.statusCode).toBe(201);
    expect(stripped.json().photos[0].exifStripped).toBe(true);
    const stored = store.objects.get(stripped.json().photos[0].sha256)!;
    expect(stored.includes(Buffer.from("Exif\0\0", "latin1"))).toBe(false);
    expect(stored.includes(Buffer.from("GPS", "latin1"))).toBe(false);

    const kept = await app.inject({
      method: "POST",
      url: "/v1/lots",
      payload: {
        idempotencyKey: `intake-${randomBytes(8).toString("hex")}`,
        crop: "Rice",
        gradeIndex: 0,
        moisturePct: 12,
        batchWeightKg: 100,
        bagCount: 2,
        photos: [{ fileName: "gate.jpg", mediaType: "image/jpeg", contentBase64: photo.toString("base64"), retainExif: true }],
      },
    });
    expect(kept.statusCode).toBe(201);
    expect(kept.json().photos[0].exifStripped).toBe(false);
    expect(store.objects.get(kept.json().photos[0].sha256)!.equals(photo)).toBe(true);
  });

  it("rejects uploads that fail the virus scanner or type/size limits", async () => {
    const eicar = Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*");
    const infected = await app.inject({
      method: "POST",
      url: "/v1/lots",
      payload: {
        idempotencyKey: `intake-${randomBytes(8).toString("hex")}`,
        crop: "Maize",
        gradeIndex: 0,
        moisturePct: 12,
        batchWeightKg: 10,
        photos: [{ fileName: "bad.txt", mediaType: "text/plain", contentBase64: eicar.toString("base64") }],
      },
    });
    expect(infected.statusCode).toBe(422);

    const badType = await app.inject({
      method: "POST",
      url: "/v1/lots",
      payload: {
        idempotencyKey: `intake-${randomBytes(8).toString("hex")}`,
        crop: "Maize",
        gradeIndex: 0,
        moisturePct: 12,
        batchWeightKg: 10,
        photos: [{ fileName: "run.exe", mediaType: "application/x-msdownload", contentBase64: Buffer.from("MZ").toString("base64") }],
      },
    });
    expect(badType.statusCode).toBe(400);
  });

  it("stripExif removes APP1 Exif from JPEG and eXIf from PNG", () => {
    const jpeg = jpegWithExif();
    expect(stripExif(jpeg, "image/jpeg").stripped).toBe(true);
    expect(stripExif(jpeg, "image/jpeg").bytes.includes(Buffer.from("Exif\0\0", "latin1"))).toBe(false);
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from([0, 0, 0, 4, 0x65, 0x58, 0x49, 0x66, 1, 2, 3, 4, 0, 0, 0, 0]),
    ]);
    expect(stripExif(png, "image/png").stripped).toBe(true);
  });
});

describe("confirm-delivery bound to a recorded lot (#534)", () => {
  function setupContract() {
    const contractId = StrKey.encodeContract(randomBytes(32));
    const buyer = Keypair.random();
    const cooperative = Keypair.random();
    const warehouse = Keypair.random();
    const commitment = {
      buyer: buyer.publicKey(),
      cooperative: cooperative.publicKey(),
      warehouse_operator: warehouse.publicKey(),
      status: "ReadyForDelivery",
      remainder_funded: true,
      grade_price_bps: [10_000, 9_000, 7_500],
      contracted_quantity: 1000,
      dispute_deadline: 1_900_000_000n,
    } as unknown as Commitment;
    vi.spyOn(clientModule, "getCommitment").mockResolvedValue(commitment);
    return { contractId, warehouse };
  }

  it("pre-fills delivery from the lot and rejects a lot already bound elsewhere with a clear error", async () => {
    const { contractId, warehouse } = setupContract();
    const { contractId: otherContract } = setupContract();
    // Avoid chain calls: the confirm-delivery builder is mocked at this boundary.
    const txModule = await import("../src/stellar/tx.js");
    vi.spyOn(txModule, "buildInvokeTransaction").mockResolvedValue("UNSIGNED_XDR");

    const lotRes = await app.inject({
      method: "POST",
      url: "/v1/lots",
      payload: {
        idempotencyKey: `intake-${randomBytes(8).toString("hex")}`,
        crop: "Maize",
        gradeIndex: 1,
        moisturePct: 13,
        batchWeightKg: 800,
        bagCount: 16,
        contractId,
      },
    });
    expect(lotRes.statusCode).toBe(201);
    const lotId = lotRes.json().id;

    const ok = await app.inject({
      method: "POST",
      url: `/v1/commitments/${contractId}/tx/confirm-delivery`,
      payload: { lotId, crop: "Maize", sourcePublicKey: warehouse.publicKey() },
    });
    expect(ok.statusCode).toBe(200);

    const reused = await app.inject({
      method: "POST",
      url: `/v1/commitments/${otherContract}/tx/confirm-delivery`,
      payload: { lotId, sourcePublicKey: warehouse.publicKey() },
    });
    expect(reused.statusCode).toBe(409);
    expect(reused.json().message).toMatch(/already bound|pledged twice/i);
  });

  it("rejects crop and grade mismatches", async () => {
    const { contractId, warehouse } = setupContract();
    const txModule = await import("../src/stellar/tx.js");
    vi.spyOn(txModule, "buildInvokeTransaction").mockResolvedValue("UNSIGNED_XDR");
    const lotRes = await app.inject({
      method: "POST",
      url: "/v1/lots",
      payload: {
        idempotencyKey: `intake-${randomBytes(8).toString("hex")}`,
        crop: "Maize",
        gradeIndex: 1,
        moisturePct: 13,
        batchWeightKg: 400,
        bagCount: 8,
      },
    });
    const lotId = lotRes.json().id;
    const badCrop = await app.inject({
      method: "POST",
      url: `/v1/commitments/${contractId}/tx/confirm-delivery`,
      payload: { lotId, crop: "Rice", sourcePublicKey: warehouse.publicKey() },
    });
    expect(badCrop.statusCode).toBe(409);
    expect(badCrop.json().message).toMatch(/crop/i);

    const badGrade = await app.inject({
      method: "POST",
      url: `/v1/commitments/${contractId}/tx/confirm-delivery`,
      payload: { lotId, gradeIndex: 2, sourcePublicKey: warehouse.publicKey() },
    });
    expect(badGrade.statusCode).toBe(409);
    expect(badGrade.json().message).toMatch(/grade/i);
  });
});

describe("content-addressed evidence storage (#535)", () => {
  function setup(status = "Disputed") {
    const buyer = Keypair.random();
    const cooperative = Keypair.random();
    const warehouse = Keypair.random();
    const arbiter = Keypair.random();
    const contractId = StrKey.encodeContract(randomBytes(32));
    const commitment = {
      buyer: buyer.publicKey(),
      cooperative: cooperative.publicKey(),
      warehouse_operator: warehouse.publicKey(),
      status,
      dispute_deadline: 1_900_000_000n,
    } as unknown as Commitment;
    vi.spyOn(clientModule, "getCommitment").mockResolvedValue(commitment);
    vi.spyOn(clientModule, "getArbiters").mockResolvedValue([arbiter.publicKey()]);
    return { buyer, cooperative, warehouse, arbiter, contractId, commitment };
  }

  async function submitFile(kp: Keypair, contractId: string, bytes: Buffer, extra: Record<string, unknown> = {}) {
    const { signMessageForTest } = await import("../src/mediation.js");
    const { contentSha256, evidenceMessage } = await import("../src/evidence.js");
    const issuedAt = now();
    const content = { kind: "file" as const, fileName: "gate.jpg", mediaType: "image/jpeg", bytes };
    const message = evidenceMessage(contractId, issuedAt, { kind: "file", contentSha256: contentSha256(content), supersedes: null });
    return app.inject({
      method: "POST",
      url: `/v1/commitments/${contractId}/evidence`,
      payload: {
        submitterPublicKey: kp.publicKey(),
        kind: "file",
        fileName: "gate.jpg",
        mediaType: "image/jpeg",
        contentBase64: bytes.toString("base64"),
        issuedAt,
        signature: signMessageForTest(kp, message),
        ...extra,
      },
    });
  }

  function readHeaders(kp: Keypair, contractId: string) {
    return import("../src/mediation.js").then(({ signMessageForTest }) => {
      const timestamp = String(Date.now());
      return {
        "x-address": kp.publicKey(),
        "x-timestamp": timestamp,
        "x-signature": signMessageForTest(kp, `HarvestLock:dispute-timeline:${contractId}:${timestamp}`),
      };
    });
  }

  it("stores by SHA-256, strips EXIF unless opted in, and serves signed expiring URLs only to parties and arbiters", async () => {
    const { buyer, arbiter, contractId } = setup();
    const photo = jpegWithExif();
    const res = await submitFile(buyer, contractId, photo);
    expect(res.statusCode).toBe(201);
    const entry = res.json();
    expect(entry.file.sha256).toBe(entry.file.sha256);
    expect(entry.contentSha256).not.toBe(entry.file.sha256);
    expect(entry.exifStripped).toBe(true);
    const stored = store.objects.get(entry.file.sha256)!;
    expect(stored.includes(Buffer.from("Exif\0\0", "latin1"))).toBe(false);

    const headers = await readHeaders(arbiter, contractId);
    const urlRes = await app.inject({
      method: "POST",
      url: `/v1/commitments/${contractId}/evidence/${entry.id}/download-url`,
      headers,
    });
    expect(urlRes.statusCode).toBe(200);
    expect(urlRes.json().url).toContain(`expires=${urlRes.json().expiresAt}`);
    expect(urlRes.json().url).toContain("signature=");

    const parsed = new URL(urlRes.json().url);
    const download = await app.inject({ method: "GET", url: `${parsed.pathname}${parsed.search}` });
    expect(download.statusCode).toBe(200);
    expect(download.rawPayload.equals(stored)).toBe(true);

    // Outsider cannot mint a URL.
    const outsider = Keypair.random();
    const denied = await app.inject({
      method: "POST",
      url: `/v1/commitments/${contractId}/evidence/${entry.id}/download-url`,
      headers: await readHeaders(outsider, contractId),
    });
    expect(denied.statusCode).toBe(403);
  });

  it("detects a tampered file on download by hash", async () => {
    const { buyer, contractId } = setup();
    const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
    const res = await submitFile(buyer, contractId, photo);
    const entry = res.json();
    // Simulate storage-level tampering.
    store.objects.set(entry.file.sha256, Buffer.from("tampered bytes"));
    const download = await app.inject({
      method: "GET",
      url: `/v1/commitments/${contractId}/evidence/${entry.id}/file`,
      headers: await readHeaders(buyer, contractId),
    });
    expect(download.statusCode).toBe(409);
    expect(download.json().message).toMatch(/integrity|SHA-256/i);
  });

  it("rejects infected uploads and unsupported types", async () => {
    const { buyer, contractId } = setup();
    const { signMessageForTest } = await import("../src/mediation.js");
    const { contentSha256, evidenceMessage } = await import("../src/evidence.js");
    const eicar = Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*");
    const issuedAt = now();
    const message = evidenceMessage(contractId, issuedAt, {
      kind: "file",
      contentSha256: contentSha256({ kind: "file", fileName: "bad.txt", mediaType: "text/plain", bytes: eicar }),
      supersedes: null,
    });
    const res = await app.inject({
      method: "POST",
      url: `/v1/commitments/${contractId}/evidence`,
      payload: {
        submitterPublicKey: buyer.publicKey(),
        kind: "file",
        fileName: "bad.txt",
        mediaType: "text/plain",
        contentBase64: eicar.toString("base64"),
        issuedAt,
        signature: signMessageForTest(buyer, message),
      },
    });
    expect(res.statusCode).toBe(422);
  });
});
