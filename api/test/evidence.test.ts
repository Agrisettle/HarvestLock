import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { randomBytes, randomUUID } from "node:crypto";
import { buildServer } from "../src/server.js";
import * as clientModule from "../src/stellar/client.js";
import type { Commitment } from "../src/stellar/client.js";
import { pool } from "../src/db/pool.js";
import { signMessageForTest } from "../src/mediation.js";
import {
  contentSha256,
  evidenceMessage,
  readSessionMessage,
  sha256Hex,
  type EvidenceContent,
  type EvidenceKind,
} from "../src/evidence.js";
import { buildTimeline } from "../src/evidenceRoutes.js";

/**
 * Issue #579. Postgres is real; the chain is faked at the module boundary
 * (`getCommitment`, `getArbiters`).
 */

let app: FastifyInstance;
const OPERATOR_KEY = "o".repeat(40);

beforeAll(async () => {
  process.env.OPERATOR_API_KEY = OPERATOR_KEY;
  app = await buildServer();
});

afterAll(async () => {
  await app.close();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const now = () => Math.floor(Date.now() / 1000);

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
  vi.spyOn(clientModule, "getCommitment").mockImplementation(async () => commitment);
  vi.spyOn(clientModule, "getArbiters").mockImplementation(async () => [arbiter.publicKey()]);
  return { buyer, cooperative, warehouse, arbiter, contractId, commitment };
}

function body(content: EvidenceContent): Record<string, unknown> {
  if (content.kind === "file") {
    return { kind: "file", fileName: content.fileName, mediaType: content.mediaType, contentBase64: content.bytes.toString("base64") };
  }
  if (content.kind === "note") return { kind: "note", note: content.note };
  return { kind: "reading", label: content.label, value: content.value, unit: content.unit, note: content.note };
}

async function submit(
  kp: Keypair,
  contractId: string,
  content: EvidenceContent,
  opts: { supersedes?: string; issuedAt?: number; signFor?: EvidenceContent; kindOverride?: EvidenceKind } = {},
) {
  const issuedAt = opts.issuedAt ?? now();
  const signedContent = opts.signFor ?? content;
  const message = evidenceMessage(contractId, issuedAt, {
    kind: signedContent.kind,
    contentSha256: contentSha256(signedContent),
    supersedes: opts.supersedes ?? null,
  });
  return app.inject({
    method: "POST",
    url: `/v1/commitments/${contractId}/evidence`,
    payload: {
      submitterPublicKey: kp.publicKey(),
      ...body(content),
      ...(opts.supersedes ? { supersedes: opts.supersedes } : {}),
      issuedAt,
      signature: signMessageForTest(kp, message),
    },
  });
}

function readHeaders(kp: Keypair, contractId: string, timestamp = String(Date.now())) {
  return {
    "x-address": kp.publicKey(),
    "x-timestamp": timestamp,
    "x-signature": signMessageForTest(kp, readSessionMessage(contractId, timestamp)),
  };
}

async function timeline(kp: Keypair, contractId: string) {
  return app.inject({ method: "GET", url: `/v1/commitments/${contractId}/evidence/timeline`, headers: readHeaders(kp, contractId) });
}

const note = (text: string): EvidenceContent => ({ kind: "note", note: text });

describe("dispute evidence (issue #579)", () => {
  describe("signing", () => {
    it("pins the canonical text each app must build", () => {
      expect(
        evidenceMessage("CABC", 1_800_000_000, { kind: "reading", contentSha256: "a".repeat(64), supersedes: "11111111-1111-1111-1111-111111111111" }),
      ).toBe(
        [
          "HarvestLock evidence v1",
          "contract: CABC",
          "issued: 1800000000",
          "kind: reading",
          `sha256: ${"a".repeat(64)}`,
          "supersedes: 11111111-1111-1111-1111-111111111111",
        ].join("\n"),
      );
      expect(readSessionMessage("CABC", "1800000000000")).toBe("HarvestLock:dispute-timeline:CABC:1800000000000");
    });

    it("hashes each kind of content the documented way", () => {
      const bytes = Buffer.from("photo bytes");
      expect(contentSha256({ kind: "file", fileName: "a.jpg", mediaType: "image/jpeg", bytes })).toBe(sha256Hex(bytes));
      expect(contentSha256(note("bags were wet"))).toBe(sha256Hex("bags were wet"));
      expect(contentSha256({ kind: "reading", label: "moisture", value: "14.2", unit: "%", note: null })).toBe(
        sha256Hex("moisture\n14.2\n%\n"),
      );
    });
  });

  it("records each kind of evidence from each party, with its hash and signature, and shows it on the timeline", async () => {
    const { buyer, cooperative, warehouse, contractId } = setup();
    const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const r1 = await submit(buyer, contractId, note("Bags at the gate were wet."));
    const r2 = await submit(warehouse, contractId, { kind: "reading", label: "moisture", value: "14.2", unit: "%", note: "Lot 7, probe 3" });
    const r3 = await submit(cooperative, contractId, { kind: "file", fileName: "dry-store.jpg", mediaType: "image/jpeg", bytes: photo });
    expect([r1.statusCode, r2.statusCode, r3.statusCode]).toEqual([201, 201, 201]);
    expect(r2.json()).toMatchObject({ role: "warehouse_operator", kind: "reading", reading: { label: "moisture", value: "14.2", unit: "%" } });
    expect(r3.json()).toMatchObject({
      role: "cooperative",
      file: { name: "dry-store.jpg", mediaType: "image/jpeg", sizeBytes: photo.length, sha256: sha256Hex(photo) },
      contentSha256: sha256Hex(photo),
    });

    const res = await timeline(buyer, contractId);
    expect(res.statusCode).toBe(200);
    const t = res.json();
    expect(t).toMatchObject({ disputed: true, disputeDeadline: "1900000000", viewer: { address: buyer.publicKey(), role: "buyer" } });
    const evidence = t.items.filter((i: { source: string }) => i.source === "evidence");
    expect(evidence.map((i: { type: string }) => i.type)).toEqual(["note", "reading", "file"]);
    expect(evidence[0].detail.signedMessage).toContain(`sha256: ${sha256Hex("Bags at the gate were wet.")}`);

    const file = await app.inject({
      method: "GET",
      url: `/v1/commitments/${contractId}/evidence/${r3.json().id}/file`,
      headers: readHeaders(warehouse, contractId),
    });
    expect(file.statusCode).toBe(200);
    expect(file.rawPayload.equals(photo)).toBe(true);
    expect(file.headers["x-content-sha256"]).toBe(sha256Hex(photo));
    expect(file.headers["content-disposition"]).toBe('attachment; filename="dry-store.jpg"');
    expect(file.headers["x-content-type-options"]).toBe("nosniff");
  });

  describe("cannot be edited after submission, only superseded", () => {
    it("refuses UPDATE and DELETE in the database itself", async () => {
      const { buyer, contractId } = setup();
      const id = (await submit(buyer, contractId, note("original"))).json().id;
      await expect(pool.query(`UPDATE dispute_evidence SET note = 'edited' WHERE id = $1`, [id])).rejects.toThrow(/append-only/);
      await expect(pool.query(`DELETE FROM dispute_evidence WHERE id = $1`, [id])).rejects.toThrow(/append-only/);
      const { rows } = await pool.query(`SELECT note FROM dispute_evidence WHERE id = $1`, [id]);
      expect(rows[0].note).toBe("original");
    });

    it("refuses changing a stored file too", async () => {
      const { buyer, contractId } = setup();
      const bytes = randomBytes(16);
      await submit(buyer, contractId, { kind: "file", fileName: "x.bin", mediaType: "application/octet-stream", bytes });
      await expect(pool.query(`UPDATE evidence_files SET content = '\\x00' WHERE sha256 = $1`, [sha256Hex(bytes)])).rejects.toThrow(/append-only/);
    });

    it("has no route that edits or deletes evidence", async () => {
      const { buyer, contractId } = setup();
      const id = (await submit(buyer, contractId, note("original"))).json().id;
      for (const method of ["PUT", "PATCH", "DELETE"] as const) {
        const res = await app.inject({ method, url: `/v1/commitments/${contractId}/evidence/${id}`, payload: { note: "edited" } });
        expect(res.statusCode).toBe(404);
      }
    });

    it("lets the submitter supersede its own entry, keeping both on the timeline", async () => {
      const { buyer, contractId } = setup();
      const first = (await submit(buyer, contractId, note("Moisture was 18%."))).json();
      const fix = await submit(buyer, contractId, note("Correction: moisture was 16%."), { supersedes: first.id });
      expect(fix.statusCode).toBe(201);
      expect(fix.json()).toMatchObject({ supersedes: first.id, supersededBy: null });
      expect(fix.json().signedMessage).toContain(`supersedes: ${first.id}`);

      const items = (await timeline(buyer, contractId)).json().items.filter((i: { source: string }) => i.source === "evidence");
      expect(items.map((i: { detail: { note: string; supersededBy: string | null } }) => [i.detail.note, i.detail.supersededBy])).toEqual([
        ["Moisture was 18%.", fix.json().id],
        ["Correction: moisture was 16%.", null],
      ]);

      const again = await submit(buyer, contractId, note("Another try."), { supersedes: first.id });
      expect(again.statusCode).toBe(409);
    });

    it("refuses superseding another party's entry, or one from another commitment", async () => {
      const { buyer, cooperative, contractId } = setup();
      const first = (await submit(buyer, contractId, note("mine"))).json();
      expect((await submit(cooperative, contractId, note("not yours"), { supersedes: first.id })).statusCode).toBe(403);
      expect((await submit(buyer, contractId, note("ghost"), { supersedes: randomUUID() })).statusCode).toBe(404);
    });
  });

  describe("refuses", () => {
    it("a signature over different content, a stale one, and a replay", async () => {
      const { buyer, contractId } = setup();
      expect((await submit(buyer, contractId, note("what I send"), { signFor: note("what I signed") })).statusCode).toBe(403);
      expect((await submit(buyer, contractId, note("old"), { issuedAt: now() - 3600 })).statusCode).toBe(400);

      const issuedAt = now();
      const message = evidenceMessage(contractId, issuedAt, { kind: "note", contentSha256: contentSha256(note("once")), supersedes: null });
      const payload = { submitterPublicKey: buyer.publicKey(), kind: "note", note: "once", issuedAt, signature: signMessageForTest(buyer, message) };
      expect((await app.inject({ method: "POST", url: `/v1/commitments/${contractId}/evidence`, payload })).statusCode).toBe(201);
      expect((await app.inject({ method: "POST", url: `/v1/commitments/${contractId}/evidence`, payload })).statusCode).toBe(409);
    });

    it("an outsider, an arbiter (who reads but doesn't submit), and a commitment that isn't disputed", async () => {
      const { arbiter, contractId } = setup();
      expect((await submit(Keypair.random(), contractId, note("hi"))).statusCode).toBe(403);
      expect((await submit(arbiter, contractId, note("hi"))).statusCode).toBe(403);
      const locked = setup("Locked");
      expect((await submit(locked.buyer, locked.contractId, note("hi"))).statusCode).toBe(409);
    });

    it("bad content", async () => {
      const { buyer, contractId } = setup();
      const bad = async (payload: object) =>
        (
          await app.inject({
            method: "POST",
            url: `/v1/commitments/${contractId}/evidence`,
            payload: { submitterPublicKey: buyer.publicKey(), issuedAt: now(), signature: "x", ...payload },
          })
        ).statusCode;
      expect(await bad({ kind: "video" })).toBe(400);
      expect(await bad({ kind: "note", note: "   " })).toBe(400);
      expect(await bad({ kind: "note", note: "x".repeat(4001) })).toBe(400);
      expect(await bad({ kind: "reading", label: "moisture", value: "wet" })).toBe(400);
      expect(await bad({ kind: "file", fileName: "a", mediaType: "not a type", contentBase64: "AAAA" })).toBe(400);
      expect(await bad({ kind: "file", fileName: "a", mediaType: "image/png", contentBase64: "" })).toBe(400);
      expect(await bad({ kind: "note", note: "x", supersedes: "nope" })).toBe(400);
    });

    it("a file over the size limit", async () => {
      const { buyer, contractId } = setup();
      const big = Buffer.alloc(2 * 1024 * 1024 + 1, 1);
      expect((await submit(buyer, contractId, { kind: "file", fileName: "big.bin", mediaType: "application/octet-stream", bytes: big })).statusCode).toBe(400);
    });
  });

  describe("who can read the timeline", () => {
    it("the parties, the commitment's arbiter and the operator; nobody else", async () => {
      const { buyer, cooperative, warehouse, arbiter, contractId } = setup();
      await submit(buyer, contractId, note("x"));
      for (const kp of [buyer, cooperative, warehouse]) expect((await timeline(kp, contractId)).statusCode).toBe(200);

      const asArbiter = await timeline(arbiter, contractId);
      expect(asArbiter.statusCode).toBe(200);
      expect(asArbiter.json().viewer).toEqual({ address: arbiter.publicKey(), role: "arbiter" });

      const asOperator = await app.inject({
        method: "GET",
        url: `/v1/commitments/${contractId}/evidence/timeline`,
        headers: { "x-operator-key": OPERATOR_KEY },
      });
      expect(asOperator.statusCode).toBe(200);
      expect(asOperator.json().viewer).toEqual({ address: null, role: "operator" });

      expect((await timeline(Keypair.random(), contractId)).statusCode).toBe(403);
      expect((await app.inject({ method: "GET", url: `/v1/commitments/${contractId}/evidence/timeline` })).statusCode).toBe(403);
      const stale = String(Date.now() - 11 * 60_000);
      expect(
        (await app.inject({ method: "GET", url: `/v1/commitments/${contractId}/evidence/timeline`, headers: readHeaders(buyer, contractId, stale) }))
          .statusCode,
      ).toBe(403);
      // A signature for one commitment doesn't open another.
      const other = StrKey.encodeContract(randomBytes(32));
      expect(
        (await app.inject({ method: "GET", url: `/v1/commitments/${other}/evidence/timeline`, headers: readHeaders(buyer, contractId) })).statusCode,
      ).toBe(403);
    });

    it("guards file downloads the same way", async () => {
      const { buyer, contractId } = setup();
      const id = (await submit(buyer, contractId, { kind: "file", fileName: "a.txt", mediaType: "text/plain", bytes: Buffer.from("hi") })).json().id;
      const outsider = Keypair.random();
      expect(
        (await app.inject({ method: "GET", url: `/v1/commitments/${contractId}/evidence/${id}/file`, headers: readHeaders(outsider, contractId) }))
          .statusCode,
      ).toBe(403);
      const noteId = (await submit(buyer, contractId, note("not a file"))).json().id;
      expect(
        (await app.inject({ method: "GET", url: `/v1/commitments/${contractId}/evidence/${noteId}/file`, headers: readHeaders(buyer, contractId) }))
          .statusCode,
      ).toBe(404);
    });
  });

  it("merges chain events, intake records, mediation and evidence into one timeline, oldest first", async () => {
    const { buyer, cooperative, warehouse, contractId } = setup();
    const t = (iso: string) => new Date(iso);
    await pool.query(`INSERT INTO sms_events (contract_id, event_key, occurrence, suppressed, created_at) VALUES ($1, 'delivery_confirmed', 1, false, $2)`, [
      contractId,
      t("2026-01-02T09:00:00Z"),
    ]);
    await pool.query(`INSERT INTO sms_events (contract_id, event_key, occurrence, suppressed, created_at) VALUES ($1, 'dispute_flagged', 1, false, $2)`, [
      contractId,
      t("2026-01-03T09:00:00Z"),
    ]);
    await pool.query(
      `INSERT INTO warehouse_bookings (warehouse_id, day, slot_time, cooperative_address, contract_id, quantity_kg, created_at)
       VALUES ($4, '2026-01-02', '08:00', $1, $2, 1000, $3)`,
      // A fresh warehouse each run: an active slot is unique per warehouse and time.
      [cooperative.publicKey(), contractId, t("2026-01-01T09:00:00Z"), `wh-${randomUUID()}`],
    );
    await pool.query(
      `INSERT INTO lot_regrades (lot_id, contract_id, previous_grade, new_grade, reason, evidence_url, assessed_by, buyer_address, cooperative_address, created_at)
       VALUES ('lot-7', $1, 'A', 'B', 'moisture over 13%', 'https://example.org/report.pdf', $2, $3, $4, $5)`,
      [contractId, warehouse.publicKey(), buyer.publicKey(), cooperative.publicKey(), t("2026-01-02T10:00:00Z")],
    );
    await pool.query(
      `INSERT INTO mediation_entries (contract_id, dispute_deadline, kind, author_address, body, signed_message, signature, created_at)
       VALUES ($1, '1900000000', 'message', $2, 'Can we talk about the grade?', 'm', $3, $4)`,
      [contractId, buyer.publicKey(), `sig-${randomUUID()}`, t("2026-01-03T10:00:00Z")],
    );
    await submit(warehouse, contractId, { kind: "reading", label: "moisture", value: "14.2", unit: "%", note: null });

    const items = (await timeline(cooperative, contractId)).json().items as { source: string; type: string; actor: string | null }[];
    expect(items.map((i) => `${i.source}:${i.type}`)).toEqual([
      "intake:delivery_slot_booked",
      "chain:delivery_confirmed",
      "intake:lot_regraded",
      "chain:dispute_flagged",
      "mediation:message",
      "evidence:reading",
    ]);
    expect(items[2]!.actor).toBe(warehouse.publicKey());
  });

  it("buildTimeline breaks ties by id, so the order is stable", () => {
    const at = new Date("2027-01-01T00:00:00Z");
    const items = buildTimeline(
      {
        chain: [
          { id: "b", event_key: "dispute_flagged", occurrence: 1, created_at: at },
          { id: "a", event_key: "delivery_confirmed", occurrence: 1, created_at: at },
        ],
        regrades: [],
        bookings: [],
        mediation: [{ id: "c", kind: "system", author_address: null, body: "offer_accepted", offer_type: null, cooperative_bps: null, status: null, created_at: at }],
      },
      [],
    );
    expect(items.map((i) => i.id)).toEqual(["a", "b", "c"]);
    expect(items[2]).toMatchObject({ source: "mediation", type: "offer_accepted", detail: {} });
  });
});
