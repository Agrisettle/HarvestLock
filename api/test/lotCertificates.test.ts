import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { buildServer } from "../src/server.js";
import { pool } from "../src/db/pool.js";
import { MemoryObjectStore } from "../src/objectStore.js";

let app: FastifyInstance;
const store = new MemoryObjectStore();
const createdLots: string[] = [];

beforeAll(async () => {
  app = await buildServer({ objectStore: store });
});

afterAll(async () => {
  for (const id of createdLots) {
    await pool.query(`DELETE FROM warehouse_lots WHERE id = $1`, [id]);
  }
  await app.close();
});

afterEach(() => vi.restoreAllMocks());

async function createLot() {
  const res = await app.inject({
    method: "POST",
    url: "/v1/lots",
    payload: {
      idempotencyKey: `cert-${randomBytes(8).toString("hex")}`,
      crop: "Maize",
      gradeIndex: 1,
      moisturePct: 13.5,
      batchWeightKg: 250,
      bagCount: 5,
    },
  });
  expect(res.statusCode).toBe(201);
  const lot = res.json();
  createdLots.push(lot.id);
  return lot;
}

describe("lot quality certificates (#538)", () => {
  it("generates a PDF certificate with the recorded lot data and hash", async () => {
    const lot = await createLot();
    const created = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/certificate`,
      payload: { inspector: "Jane Inspector" },
    });
    expect(created.statusCode).toBe(201);
    const cert = created.json();
    expect(cert.certificateId).toMatch(/^QC-[0-9A-F]+$/);
    expect(cert).toMatchObject({
      lotId: lot.id,
      crop: "Maize",
      gradeIndex: 1,
      weightKg: 250,
      moisturePct: 13.5,
      inspector: "Jane Inspector",
    });
    expect(cert.issuedAt).toEqual(expect.any(String));
    expect(cert.dataHash).toMatch(/^[0-9a-f]{64}$/);
    expect(cert.pdfSha256).toMatch(/^[0-9a-f]{64}$/);

    const pdfRes = await app.inject({ method: "GET", url: `/v1/lots/${lot.id}/certificate.pdf` });
    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.headers["content-type"]).toContain("application/pdf");
    const pdf = pdfRes.rawPayload;
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");

    const verify = await app.inject({
      method: "POST",
      url: "/v1/lots/certificates/verify",
      payload: { certificateId: cert.certificateId, fileBase64: pdf.toString("base64") },
    });
    expect(verify.statusCode).toBe(200);
    expect(verify.json()).toMatchObject({
      valid: true,
      certificateId: cert.certificateId,
      hashMatches: true,
      pdfIntegrityMatches: true,
      hash: cert.dataHash,
    });
    expect(verify.json().record).toMatchObject({
      lotId: lot.id,
      gradeIndex: 1,
      moisturePct: 13.5,
      inspector: "Jane Inspector",
    });

    // Looking up by certificate id shows the recorded data and hash match.
    const lookup = await app.inject({ method: "GET", url: `/v1/lots/certificates/${cert.certificateId}` });
    expect(lookup.statusCode).toBe(200);
    expect(lookup.json()).toMatchObject({
      certificateId: cert.certificateId,
      dataHash: cert.dataHash,
      hashMatches: true,
      valid: true,
    });
  });

  it("rejects an altered PDF even when its embedded certificate data is unchanged", async () => {
    const lot = await createLot();
    const created = await app.inject({
      method: "POST",
      url: `/v1/lots/${lot.id}/certificate`,
      payload: { inspector: "Jane Inspector" },
    });
    const cert = created.json();
    const pdfRes = await app.inject({ method: "GET", url: `/v1/lots/${lot.id}/certificate.pdf` });
    const original = pdfRes.rawPayload;

    // Valid original passes.
    const originalVerify = await app.inject({
      method: "POST",
      url: "/v1/lots/certificates/verify",
      payload: { fileBase64: original.toString("base64") },
    });
    expect(originalVerify.json().valid).toBe(true);

    // Re-save with a changed title: still a readable PDF with the same
    // embedded certificate id/hash, but the bytes differ from the issued file.
    const doc = await PDFDocument.load(original, { updateMetadata: false });
    doc.setTitle("Altered certificate");
    const altered = Buffer.from(await doc.save({ useObjectStreams: false }));
    expect(altered.equals(original)).toBe(false);

    const alteredVerify = await app.inject({
      method: "POST",
      url: "/v1/lots/certificates/verify",
      payload: { certificateId: cert.certificateId, fileBase64: altered.toString("base64") },
    });
    expect(alteredVerify.statusCode).toBe(200);
    expect(alteredVerify.json()).toMatchObject({
      valid: false,
      certificateId: cert.certificateId,
      pdfIntegrityMatches: false,
    });
    expect(alteredVerify.json().reason).toMatch(/altered|differ/i);
  });

  it("fails verification for an unknown certificate id", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/v1/lots/certificates/verify",
      payload: { certificateId: "QC-DOESNOTEXIST" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ valid: false, reason: "certificate not found" });
  });
});
