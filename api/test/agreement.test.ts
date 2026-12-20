import "dotenv/config";
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { inflateSync } from "node:zlib";
import { Keypair } from "@stellar/stellar-sdk";
import { buildServer } from "../src/server.js";
import { pool } from "../src/db/pool.js";
import { toCanonicalTerms, hashTerms, type CanonicalTerms } from "../src/agreement/terms.js";
import { agreementLines, renderAgreementPdf, extractTermsHash } from "../src/agreement/pdf.js";
import type { Commitment, OracleConfig } from "../src/stellar/client.js";

function fakeCommitment(overrides: Partial<Commitment> = {}): Commitment {
  return {
    buyer: Keypair.random().publicKey(),
    cooperative: Keypair.random().publicKey(),
    warehouse_operator: Keypair.random().publicKey(),
    token: "CBCEGSHJYB7MKQ7BMWM62LXW4SV2NWNLEYJT6GLGZS3EIV7LO73AZPJI",
    total_amount: 1_000_000n,
    advance1_bps: 3000,
    advance2_bps: 3000,
    claim_window_secs: 86_400n,
    remainder_window_secs: 7200n,
    status: "Funded",
    created_at: 1_700_000_000n,
    delivery_deadline: 1_700_900_000n,
    advance1_deadline: 0n,
    advance1_claimed: false,
    advance1_expired: false,
    advance2_deadline: 0n,
    advance2_claimed: false,
    advance2_expired: false,
    remainder_deadline: 0n,
    remainder_funded: false,
    contracted_quantity: 5000,
    grade_price_bps: [10000, 9500, 9000],
    delivered_quantity: 0,
    grade_index: 0,
    settlement_bps: 0,
    fx_resolved: false,
    fx_adjusted_total: 0n,
    fx_shortfall_amount: 0n,
    fx_shortfall_funded: false,
    fx_shortfall_deadline: 0n,
    dispute_pre_status: "",
    dispute_deadline: 0n,
    ...overrides,
  };
}

const FAKE_ORACLE: OracleConfig = {
  oracle_contract: "CBCEGSHJYB7MKQ7BMWM62LXW4SV2NWNLEYJT6GLGZS3EIV7LO73AZPJI",
  price_asset: "USDC",
  max_age_secs: 300n,
  denominated_amount: 2_000_000n,
};

const FAKE_CONTRACT_ID = "CBCEGSHJYB7MKQ7BMWM62LXW4SV2NWNLEYJT6GLGZS3EIV7LO73AZPJI";

/**
 * Pulls every Tj/TJ-shown string out of a PDF's content streams, enough to
 * assert the agreement PDF's visible text without a third-party PDF text
 * extractor: the only general-purpose one available (pdf-parse) bundles a
 * circa-2017 pdfjs that intermittently rejects pdf-lib's modern output
 * (InvalidPDFException / "bad XRef entry") on an otherwise well-formed PDF
 * — since pdf.ts's renderer only ever uses simple drawText calls (no
 * images, no object streams — see its useObjectStreams:false), a small
 * extractor written against that known, controlled output is more
 * reliable here than a general one that doesn't actually understand it.
 */
function extractPdfText(pdfBytes: Uint8Array): string {
  const raw = Buffer.from(pdfBytes).toString("latin1");
  const streamRe = /<<([^>]*)>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/g;
  const tjRe = /\(((?:\\.|[^()\\])*)\)\s*Tj/g;
  const tjArrRe = /\[((?:[^[\]])*)\]\s*TJ/g;
  const partRe = /\(((?:\\.|[^()\\])*)\)/g;
  const unescape = (s: string) =>
    s.replace(/\\([()\\nrtbf])/g, (_, c: string) => ({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" }[c] ?? c));

  let text = "";
  let m: RegExpExecArray | null;
  while ((m = streamRe.exec(raw))) {
    const dict = m[1]!;
    let body = Buffer.from(m[2]!, "latin1");
    if (/\/Filter\s*\/FlateDecode/.test(dict)) {
      try {
        body = inflateSync(body);
      } catch {
        continue;
      }
    }
    const content = body.toString("latin1");
    let t: RegExpExecArray | null;
    tjRe.lastIndex = 0;
    while ((t = tjRe.exec(content))) text += `${unescape(t[1]!)}\n`;
    let a: RegExpExecArray | null;
    tjArrRe.lastIndex = 0;
    while ((a = tjArrRe.exec(content))) {
      let p: RegExpExecArray | null;
      partRe.lastIndex = 0;
      while ((p = partRe.exec(a[1]!))) text += unescape(p[1]!);
      text += "\n";
    }
  }
  return text;
}

describe("agreement PDF (#556)", () => {
  describe("terms snapshot: every field appears in the generated PDF", () => {
    it("prints every canonical terms field, with an oracle configured", async () => {
      const commitment = fakeCommitment();
      const terms = toCanonicalTerms(FAKE_CONTRACT_ID, commitment, FAKE_ORACLE);
      const termsHash = hashTerms(terms);
      const pdfBytes = await renderAgreementPdf(terms, termsHash);

      const text = extractPdfText(pdfBytes);

      for (const { label, value } of agreementLines(terms)) {
        expect(text).toContain(label);
        expect(text).toContain(value);
      }
      expect(text).toContain(termsHash);
    });

    it("prints every canonical terms field, with no oracle configured", async () => {
      const commitment = fakeCommitment();
      const terms = toCanonicalTerms(FAKE_CONTRACT_ID, commitment, null);
      const termsHash = hashTerms(terms);
      const pdfBytes = await renderAgreementPdf(terms, termsHash);

      const text = extractPdfText(pdfBytes);

      for (const { label, value } of agreementLines(terms)) {
        expect(text).toContain(label);
        expect(text).toContain(value);
      }
    });

    it("walks every field DRAFT_FIELDS-equivalent terms key so a future field can't silently go unprinted", async () => {
      const commitment = fakeCommitment();
      const terms = toCanonicalTerms(FAKE_CONTRACT_ID, commitment, FAKE_ORACLE);
      const printedValues = new Set(agreementLines(terms).map((l) => l.value));

      for (const [key, value] of Object.entries(terms)) {
        if (key === "oracleConfig") {
          for (const v of Object.values(value as Record<string, string>)) {
            expect(printedValues.has(v)).toBe(true);
          }
          continue;
        }
        const stringValue = Array.isArray(value) ? value.join(", ") : String(value);
        expect(printedValues.has(stringValue)).toBe(true);
      }
    });
  });

  describe("hashing", () => {
    it("is deterministic and independent of object key order", async () => {
      const commitment = fakeCommitment();
      const terms: CanonicalTerms = toCanonicalTerms(FAKE_CONTRACT_ID, commitment, FAKE_ORACLE);
      // Same values, every object's keys inserted in reverse — stableStringify
      // sorts keys at every level, so this must still hash identically.
      const reordered = {
        oracleConfig: terms.oracleConfig
          ? {
              denominatedAmount: terms.oracleConfig.denominatedAmount,
              maxAgeSecs: terms.oracleConfig.maxAgeSecs,
              priceAsset: terms.oracleConfig.priceAsset,
              oracleContract: terms.oracleConfig.oracleContract,
            }
          : null,
        gradePriceBps: terms.gradePriceBps,
        contractedQuantity: terms.contractedQuantity,
        deliveryDeadline: terms.deliveryDeadline,
        remainderWindowSecs: terms.remainderWindowSecs,
        claimWindowSecs: terms.claimWindowSecs,
        advance2Bps: terms.advance2Bps,
        advance1Bps: terms.advance1Bps,
        totalAmount: terms.totalAmount,
        token: terms.token,
        warehouseOperator: terms.warehouseOperator,
        cooperative: terms.cooperative,
        buyer: terms.buyer,
        contractId: terms.contractId,
      } as CanonicalTerms;
      expect(hashTerms(terms)).toBe(hashTerms(reordered));
    });

    it("changes if any term field changes", () => {
      const commitment = fakeCommitment();
      const terms = toCanonicalTerms(FAKE_CONTRACT_ID, commitment, FAKE_ORACLE);
      const changed = toCanonicalTerms(FAKE_CONTRACT_ID, fakeCommitment({ total_amount: commitment.total_amount + 1n }), FAKE_ORACLE);
      expect(hashTerms(terms)).not.toBe(hashTerms(changed));
    });

    it("round-trips through the PDF's embedded Subject metadata", async () => {
      const commitment = fakeCommitment();
      const terms = toCanonicalTerms(FAKE_CONTRACT_ID, commitment, FAKE_ORACLE);
      const termsHash = hashTerms(terms);
      const pdfBytes = await renderAgreementPdf(terms, termsHash);
      expect(await extractTermsHash(pdfBytes)).toBe(termsHash);
    });

    it("returns null for a PDF with no HarvestLock hash", async () => {
      const { PDFDocument } = await import("pdf-lib");
      const doc = await PDFDocument.create();
      doc.addPage();
      const bytes = await doc.save();
      expect(await extractTermsHash(bytes)).toBeNull();
    });
  });

  describe("HTTP routes", () => {
    let app: Awaited<ReturnType<typeof buildServer>>;
    let terms: CanonicalTerms;

    beforeEach(async () => {
      await pool.query("TRUNCATE agreement_hashes");
      const commitment = fakeCommitment();
      terms = toCanonicalTerms(FAKE_CONTRACT_ID, commitment, FAKE_ORACLE);
      app = await buildServer({ agreementFetchTerms: async () => terms });
    });

    afterAll(async () => {
      await pool.end();
    });

    it("GET agreement.pdf returns a PDF carrying the terms hash, and records it for verify", async () => {
      const res = await app.inject({ method: "GET", url: `/v1/commitments/${FAKE_CONTRACT_ID}/agreement.pdf` });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("application/pdf");
      const termsHash = res.headers["x-terms-hash"];
      expect(typeof termsHash).toBe("string");

      const { rows } = await pool.query("SELECT contract_id, terms_hash FROM agreement_hashes WHERE contract_id = $1", [FAKE_CONTRACT_ID]);
      expect(rows).toHaveLength(1);
      expect(rows[0].terms_hash).toBe(termsHash);
    });

    it("rejects a malformed contract ID with 400, not a 500", async () => {
      const res = await app.inject({ method: "GET", url: "/v1/commitments/not-a-contract/agreement.pdf" });
      expect(res.statusCode).toBe(400);
    });

    it("GET agreement/terms returns localized labels for the requested lang", async () => {
      const res = await app.inject({ method: "GET", url: `/v1/commitments/${FAKE_CONTRACT_ID}/agreement/terms?lang=yo` });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.locale).toBe("yo");
      expect(body.terms.contractId).toBe(FAKE_CONTRACT_ID);
      expect(body.labels.buyer).toBe("Olùrà");
    });

    it("rejects an unsupported lang with 400", async () => {
      const res = await app.inject({ method: "GET", url: `/v1/commitments/${FAKE_CONTRACT_ID}/agreement/terms?lang=fr` });
      expect(res.statusCode).toBe(400);
    });

    it("verify matches a commitment whose agreement was generated", async () => {
      const generated = await app.inject({ method: "GET", url: `/v1/commitments/${FAKE_CONTRACT_ID}/agreement.pdf` });
      const fileBase64 = generated.rawPayload.toString("base64");

      const res = await app.inject({
        method: "POST",
        url: "/v1/commitments/agreement/verify",
        payload: { fileBase64 },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ matches: true, contractId: FAKE_CONTRACT_ID });
    });

    it("verify reports no match for a PDF whose terms were never generated through the API", async () => {
      const otherTerms = toCanonicalTerms(FAKE_CONTRACT_ID, fakeCommitment({ total_amount: 42n }), null);
      const bytes = await renderAgreementPdf(otherTerms, hashTerms(otherTerms));

      const res = await app.inject({
        method: "POST",
        url: "/v1/commitments/agreement/verify",
        payload: { fileBase64: Buffer.from(bytes).toString("base64") },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ matches: false, contractId: null, reason: "no commitment's generated agreement has this terms hash" });
    });

    it("verify rejects a non-PDF upload with 400, not a 500", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/v1/commitments/agreement/verify",
        payload: { fileBase64: Buffer.from("not a pdf").toString("base64") },
      });
      expect(res.statusCode).toBe(400);
    });

    it("verify rejects a missing fileBase64 with 400", async () => {
      const res = await app.inject({ method: "POST", url: "/v1/commitments/agreement/verify", payload: {} });
      expect(res.statusCode).toBe(400);
    });
  });
});
