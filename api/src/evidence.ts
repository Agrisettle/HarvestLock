import { createHash } from "node:crypto";
import { BadRequestError } from "./errors.js";

/**
 * Dispute evidence (issue #579): what a party may submit, how its content
 * is hashed, and the exact text the party signs. The routes are in
 * src/evidenceRoutes.ts and the flow in docs/dispute-evidence.md.
 *
 * Like the mediation thread (src/mediation.ts), the API has no sessions,
 * so every submission is SEP-53-signed by the party, and the signature is
 * stored with the entry. The signed text names the content's SHA-256, so
 * the signature also pins what was submitted.
 */

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_NOTE_CHARS = 4000;
export const READ_SESSION_MS = 10 * 60_000;

export type EvidenceKind = "file" | "note" | "reading";

export type EvidenceContent =
  | { kind: "file"; fileName: string; mediaType: string; bytes: Buffer }
  | { kind: "note"; note: string }
  | { kind: "reading"; label: string; value: string; unit: string | null; note: string | null };

export const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/**
 * The hash a submission signs. A file's is the hash of its bytes, so anyone
 * holding the original can check it. A note's is the hash of its text. A
 * reading's is the hash of `label\nvalue\nunit\nnote`, with empty strings
 * for missing parts.
 */
export function contentSha256(c: EvidenceContent): string {
  if (c.kind === "file") return sha256Hex(c.bytes);
  if (c.kind === "note") return sha256Hex(Buffer.from(c.note, "utf8"));
  return sha256Hex(Buffer.from([c.label, c.value, c.unit ?? "", c.note ?? ""].join("\n"), "utf8"));
}

/** The exact text a party signs to submit evidence. Each app builds the same text (`src/evidence.ts`). */
export function evidenceMessage(
  contractId: string,
  issuedAt: number,
  e: { kind: EvidenceKind; contentSha256: string; supersedes: string | null },
): string {
  const lines = [
    "HarvestLock evidence v1",
    `contract: ${contractId}`,
    `issued: ${issuedAt}`,
    `kind: ${e.kind}`,
    `sha256: ${e.contentSha256}`,
  ];
  if (e.supersedes) lines.push(`supersedes: ${e.supersedes}`);
  return lines.join("\n");
}

/** What a party or arbiter signs to read a commitment's timeline for ten minutes. */
export const readSessionMessage = (contractId: string, timestampMs: string) =>
  `HarvestLock:dispute-timeline:${contractId}:${timestampMs}`;

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || value.trim() === "") throw new BadRequestError(`${field} is required`);
  const v = value.trim();
  if ([...v].length > max) throw new BadRequestError(`${field} is longer than ${max} characters`);
  return v;
}

function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null || value === "") return null;
  return text(value, field, max);
}

const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Validates a submission body into content. Throws a 400 naming the first problem. */
export function parseContent(body: Record<string, unknown>): EvidenceContent {
  switch (body.kind) {
    case "note":
      return { kind: "note", note: text(body.note, "note", MAX_NOTE_CHARS) };
    case "reading": {
      const value = typeof body.value === "number" ? String(body.value) : body.value;
      if (typeof value !== "string" || !/^-?[0-9]{1,12}(\.[0-9]{1,6})?$/.test(value.trim())) {
        throw new BadRequestError("value must be a decimal number, e.g. 13.5");
      }
      return {
        kind: "reading",
        label: text(body.label, "label", 80),
        value: value.trim(),
        unit: optionalText(body.unit, "unit", 20),
        note: optionalText(body.note, "note", MAX_NOTE_CHARS),
      };
    }
    case "file": {
      const fileName = text(body.fileName, "fileName", 200);
      const mediaType = text(body.mediaType, "mediaType", 100);
      if (!MEDIA_TYPE.test(mediaType)) throw new BadRequestError(`mediaType is not a media type: ${mediaType}`);
      if (typeof body.contentBase64 !== "string" || !BASE64.test(body.contentBase64) || body.contentBase64.length === 0) {
        throw new BadRequestError("contentBase64 must be the file's bytes, base64-encoded");
      }
      const bytes = Buffer.from(body.contentBase64, "base64");
      if (bytes.length === 0) throw new BadRequestError("the file is empty");
      if (bytes.length > MAX_FILE_BYTES) throw new BadRequestError(`the file is larger than ${MAX_FILE_BYTES} bytes`);
      return { kind: "file", fileName, mediaType, bytes };
    }
    default:
      throw new BadRequestError(`kind must be file, note or reading, got ${String(body.kind)}`);
  }
}
