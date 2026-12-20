/**
 * Bulk import cooperative members from CSV (#564).
 *
 * Parses a CSV string with column mapping, normalises phone numbers to
 * E.164, detects duplicates, and returns per-row errors alongside the
 * valid rows. The caller (server.ts) decides whether to commit the
 * valid rows or reject the whole batch.
 */

export interface CsvImportRow {
  phoneNumber: string;
  shareBps: number;
}

export interface CsvRowError {
  row: number;
  message: string;
}

export interface CsvImportResult {
  valid: CsvImportRow[];
  errors: CsvRowError[];
  totalRows: number;
}

const MAX_ROWS = 1000;

/**
 * Normalises a phone number to E.164: strips spaces/dashes/parens,
 * ensures a leading +. Returns null if the result doesn't look like a
 * plausible E.164 number (7–15 digits after the +).
 */
export function normalizePhone(raw: string): string | null {
  let cleaned = raw.replace(/[\s\-().]/g, "");
  if (!cleaned.startsWith("+")) {
    if (/^00/.test(cleaned)) {
      cleaned = "+" + cleaned.slice(2);
    } else if (/^[1-9]/.test(cleaned)) {
      cleaned = "+" + cleaned;
    } else {
      return null;
    }
  }
  if (!/^\+[1-9]\d{6,14}$/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Parses a CSV string into validated import rows. The CSV must have a
 * header row with at least `phone` (or `phone_number`) and `share_bps`
 * (or `share`) columns (case-insensitive). Extra columns are ignored.
 */
export function parseCsvImport(csv: string): CsvImportResult {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    return { valid: [], errors: [{ row: 0, message: "CSV is empty" }], totalRows: 0 };
  }

  const headerLine = lines[0]!;
  const headers = headerLine.split(",").map((h) => h.trim().toLowerCase().replace(/['"]/g, ""));

  const phoneIdx = headers.findIndex((h) => h === "phone" || h === "phone_number" || h === "phonenumber");
  const shareIdx = headers.findIndex((h) => h === "share_bps" || h === "share" || h === "sharebps");

  if (phoneIdx === -1) {
    return { valid: [], errors: [{ row: 1, message: "Missing required column: phone or phone_number" }], totalRows: 0 };
  }
  if (shareIdx === -1) {
    return { valid: [], errors: [{ row: 1, message: "Missing required column: share_bps or share" }], totalRows: 0 };
  }

  const dataLines = lines.slice(1);
  if (dataLines.length > MAX_ROWS) {
    return {
      valid: [],
      errors: [{ row: 0, message: `CSV has ${dataLines.length} data rows, maximum is ${MAX_ROWS}` }],
      totalRows: dataLines.length,
    };
  }

  const valid: CsvImportRow[] = [];
  const errors: CsvRowError[] = [];
  const seenPhones = new Map<string, number>();

  for (let i = 0; i < dataLines.length; i++) {
    const rowNum = i + 2; // 1-indexed, +1 for header
    const cols = dataLines[i]!.split(",").map((c) => c.trim().replace(/^['"]|['"]$/g, ""));

    const rawPhone = cols[phoneIdx] ?? "";
    const rawShare = cols[shareIdx] ?? "";

    if (!rawPhone && !rawShare) continue; // skip blank rows

    const phone = normalizePhone(rawPhone);
    if (!phone) {
      errors.push({ row: rowNum, message: `Invalid phone number: ${rawPhone}` });
      continue;
    }

    const shareBps = Number(rawShare);
    if (!Number.isInteger(shareBps) || shareBps < 0 || shareBps > 10_000) {
      errors.push({ row: rowNum, message: `share_bps must be an integer 0–10000, got: ${rawShare}` });
      continue;
    }

    const prevRow = seenPhones.get(phone);
    if (prevRow !== undefined) {
      errors.push({ row: rowNum, message: `Duplicate phone number ${phone} (first seen row ${prevRow})` });
      continue;
    }

    seenPhones.set(phone, rowNum);
    valid.push({ phoneNumber: phone, shareBps });
  }

  return { valid, errors, totalRows: dataLines.length };
}
