import { createHash, randomBytes } from "node:crypto";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { pool } from "./db/pool.js";
import { BadRequestError, HttpError, NotFoundError } from "./errors.js";
import { getLot } from "./lots.js";

/**
 * Lot quality certificate (#538): a portable PDF generated from intake data.
 * The canonical data is hashed, the PDF embeds the certificate id and hash,
 * and the exact PDF bytes are hashed too so any alteration fails verification.
 */

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

export interface CertificateData {
  certificateId: string;
  lotId: string;
  crop: string;
  gradeIndex: number;
  weightKg: number;
  moisturePct: number | null;
  inspector: string;
  issuedAt: string;
}

export interface LotCertificateRecord extends CertificateData {
  dataHash: string;
  pdfSha256: string;
}

export interface LotCertificateRow {
  certificate_id: string;
  lot_id: string;
  crop: string;
  grade_index: number;
  weight_kg: string | number;
  moisture_pct: string | number | null;
  inspector: string;
  issued_at: Date;
  data_hash: string;
  pdf_sha256: string;
  pdf_bytes: Buffer;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

export function certificateDataHash(data: CertificateData): string {
  return sha256Hex(stableStringify(data));
}

export function serializeCertificateRow(row: LotCertificateRow): LotCertificateRecord {
  const data: CertificateData = {
    certificateId: row.certificate_id,
    lotId: row.lot_id,
    crop: row.crop,
    gradeIndex: row.grade_index,
    weightKg: Number(row.weight_kg),
    moisturePct: row.moisture_pct === null ? null : Number(row.moisture_pct),
    inspector: row.inspector,
    issuedAt: new Date(row.issued_at).toISOString(),
  };
  return {
    ...data,
    dataHash: row.data_hash,
    pdfSha256: row.pdf_sha256,
  };
}

const SIGNATURE_RE = /^harvestlock-quality-cert:([A-Z0-9-]+):sha256:([0-9a-f]{64})$/;

export async function renderCertificatePdf(data: CertificateData, dataHash: string): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`HarvestLock quality certificate ${data.certificateId}`);
  doc.setSubject(`harvestlock-quality-cert:${data.certificateId}:sha256:${dataHash}`);
  doc.setKeywords(["HarvestLock", "quality-certificate", data.certificateId, dataHash]);

  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  let y = 740;
  const line = (text: string, opts: { bold?: boolean; size?: number } = {}) => {
    page.drawText(text, {
      x: 50,
      y,
      size: opts.size ?? 11,
      font: opts.bold ? bold : font,
      color: rgb(0, 0, 0),
    });
    y -= 20;
  };

  line("HarvestLock Quality Certificate", { bold: true, size: 18 });
  y -= 10;
  line(`Certificate ID: ${data.certificateId}`);
  line(`Lot: ${data.lotId}`);
  line(`Crop: ${data.crop}`);
  line(`Grade index: ${data.gradeIndex}`);
  line(`Weight: ${data.weightKg} kg`);
  line(`Moisture: ${data.moisturePct === null ? "-" : `${data.moisturePct}%`}`);
  line(`Inspector: ${data.inspector}`);
  line(`Issued at: ${data.issuedAt}`);
  y -= 10;
  line(`Data hash (SHA-256): ${dataHash}`, { bold: true, size: 9 });
  line("Verify this certificate on the public verification page.", { size: 9 });

  return doc.save({ useObjectStreams: false });
}

export async function extractCertificateMetadata(pdfBytes: Uint8Array): Promise<{ certificateId: string; dataHash: string } | null> {
  const doc = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  const subject = doc.getSubject();
  const match = subject?.match(SIGNATURE_RE);
  if (!match) return null;
  return { certificateId: match[1]!, dataHash: match[2]! };
}

function parseInspector(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new BadRequestError("inspector is required");
  }
  const trimmed = value.trim();
  if (trimmed.length > 120) throw new BadRequestError("inspector is longer than 120 characters");
  return trimmed;
}

export async function createLotCertificate(lotId: string, inspectorInput: unknown): Promise<{ record: LotCertificateRecord; created: boolean }> {
  const inspector = parseInspector(inspectorInput);
  const lot = await getLot(lotId);
  if (!lot) throw new NotFoundError(`lot ${lotId} was not found`);

  const existing = await getLotCertificateRowByLot(lotId);
  if (existing) return { record: serializeCertificateRow(existing), created: false };

  const certificateId = `QC-${randomBytes(6).toString("hex").toUpperCase()}`;
  const data: CertificateData = {
    certificateId,
    lotId: lot.id,
    crop: lot.crop,
    gradeIndex: lot.gradeIndex,
    weightKg: lot.weightKg,
    moisturePct: lot.moisturePct,
    inspector,
    issuedAt: new Date().toISOString(),
  };
  const dataHash = certificateDataHash(data);
  const pdfBytes = Buffer.from(await renderCertificatePdf(data, dataHash));
  const pdfSha256 = sha256Hex(pdfBytes);

  try {
    const { rows } = await pool.query<LotCertificateRow>(
      `INSERT INTO lot_certificates
         (certificate_id, lot_id, crop, grade_index, weight_kg, moisture_pct, inspector,
          issued_at, data_hash, pdf_sha256, pdf_bytes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        certificateId,
        lot.id,
        lot.crop,
        lot.gradeIndex,
        lot.weightKg,
        lot.moisturePct,
        inspector,
        data.issuedAt,
        dataHash,
        pdfSha256,
        pdfBytes,
      ],
    );
    return { record: serializeCertificateRow(rows[0]!), created: true };
  } catch (err) {
    const pg = err as { code?: string; constraint?: string };
    if (pg.code === "23505" && pg.constraint?.includes("lot_id")) {
      const raced = await getLotCertificateRowByLot(lotId);
      if (raced) return { record: serializeCertificateRow(raced), created: false };
    }
    throw err;
  }
}

async function getLotCertificateRowByLot(lotId: string): Promise<LotCertificateRow | null> {
  const { rows } = await pool.query<LotCertificateRow>(
    `SELECT * FROM lot_certificates WHERE lot_id = $1`,
    [lotId],
  );
  return rows[0] ?? null;
}

export async function getLotCertificate(certificateId: string): Promise<LotCertificateRecord> {
  const { rows } = await pool.query<LotCertificateRow>(
    `SELECT * FROM lot_certificates WHERE certificate_id = $1`,
    [certificateId],
  );
  if (!rows[0]) throw new NotFoundError(`certificate ${certificateId} was not found`);
  return serializeCertificateRow(rows[0]);
}

export async function getLotCertificatePdf(certificateId: string): Promise<{ record: LotCertificateRecord; pdf: Buffer }> {
  const { rows } = await pool.query<LotCertificateRow>(
    `SELECT * FROM lot_certificates WHERE certificate_id = $1`,
    [certificateId],
  );
  if (!rows[0]) throw new NotFoundError(`certificate ${certificateId} was not found`);
  return { record: serializeCertificateRow(rows[0]), pdf: Buffer.from(rows[0].pdf_bytes) };
}

export async function getLotCertificateByLot(lotId: string): Promise<LotCertificateRecord> {
  const row = await getLotCertificateRowByLot(lotId);
  if (!row) throw new NotFoundError(`lot ${lotId} has no quality certificate yet`);
  return serializeCertificateRow(row);
}

function verifyRecordedHash(record: LotCertificateRecord): boolean {
  return certificateDataHash({
    certificateId: record.certificateId,
    lotId: record.lotId,
    crop: record.crop,
    gradeIndex: record.gradeIndex,
    weightKg: record.weightKg,
    moisturePct: record.moisturePct,
    inspector: record.inspector,
    issuedAt: record.issuedAt,
  }) === record.dataHash;
}

export interface CertificateVerification {
  valid: boolean;
  certificateId: string | null;
  hashMatches: boolean;
  pdfIntegrityMatches: boolean | null;
  hash: string | null;
  reason?: string;
  record?: LotCertificateRecord;
}

/**
 * Verifies either a certificate id (optionally with a hash to compare) or an
 * uploaded PDF. A PDF is valid only when every byte matches the stored
 * original AND its embedded hash matches the recorded data hash. Any edit to
 * the PDF bytes therefore fails verification.
 */
export async function verifyLotCertificate(input: {
  certificateId?: unknown;
  fileBase64?: unknown;
  hash?: unknown;
}): Promise<CertificateVerification> {
  const hasFile = typeof input.fileBase64 === "string" && input.fileBase64.length > 0;
  const providedId = typeof input.certificateId === "string" && input.certificateId.trim().length > 0
    ? input.certificateId.trim()
    : null;
  if (!hasFile && !providedId) {
    throw new BadRequestError("certificateId or fileBase64 is required");
  }

  let fileBytes: Buffer | null = null;
  if (hasFile) {
    try {
      fileBytes = Buffer.from(input.fileBase64 as string, "base64");
    } catch {
      throw new BadRequestError("fileBase64 is not valid base64");
    }
    if (fileBytes.length === 0) throw new BadRequestError("fileBase64 is empty");
  }

  let embeddedId: string | null = null;
  let embeddedHash: string | null = null;
  if (fileBytes) {
    let metadata: { certificateId: string; dataHash: string } | null = null;
    try {
      metadata = await extractCertificateMetadata(fileBytes);
    } catch {
      return {
        valid: false,
        certificateId: providedId,
        hashMatches: false,
        pdfIntegrityMatches: false,
        hash: null,
        reason: "not a readable HarvestLock quality certificate PDF",
      };
    }
    if (!metadata) {
      return {
        valid: false,
        certificateId: providedId,
        hashMatches: false,
        pdfIntegrityMatches: false,
        hash: null,
        reason: "not a HarvestLock quality certificate PDF",
      };
    }
    embeddedId = metadata.certificateId;
    embeddedHash = metadata.dataHash;
  }

  const lookupId = embeddedId ?? providedId!;
  if (providedId && embeddedId && providedId !== embeddedId) {
    return {
      valid: false,
      certificateId: embeddedId,
      hashMatches: false,
      pdfIntegrityMatches: false,
      hash: null,
      reason: "certificate id does not match the PDF's embedded certificate id",
    };
  }

  let record: LotCertificateRecord;
  try {
    record = await getLotCertificate(lookupId);
  } catch (err) {
    if (err instanceof HttpError && err.statusCode === 404) {
      return {
        valid: false,
        certificateId: lookupId,
        hashMatches: false,
        pdfIntegrityMatches: fileBytes ? false : null,
        hash: null,
        reason: "certificate not found",
      };
    }
    throw err;
  }

  const recordedHashValid = verifyRecordedHash(record);
  const embeddedHashMatches = embeddedHash === null ? recordedHashValid : embeddedHash === record.dataHash;
  const providedHashMatches =
    typeof input.hash === "string" && input.hash.length > 0 ? input.hash.toLowerCase() === record.dataHash : true;
  const pdfIntegrityMatches = fileBytes ? sha256Hex(fileBytes) === record.pdfSha256 : null;

  const hashMatches = recordedHashValid && embeddedHashMatches && providedHashMatches;
  const valid = hashMatches && (pdfIntegrityMatches === null || pdfIntegrityMatches);
  const reason = valid
    ? undefined
    : !recordedHashValid
      ? "recorded data does not match its stored hash"
      : !embeddedHashMatches
        ? "embedded hash does not match the recorded hash"
        : !providedHashMatches
          ? "provided hash does not match the recorded hash"
          : "PDF bytes differ from the issued certificate (file was altered)";

  return {
    valid,
    certificateId: record.certificateId,
    hashMatches,
    pdfIntegrityMatches,
    hash: record.dataHash,
    ...(reason ? { reason } : {}),
    record,
  };
}
