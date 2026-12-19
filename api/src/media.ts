import { BadRequestError, HttpError } from "./errors.js";

/**
 * Upload media handling for lots and dispute evidence (#535).
 *
 * Images are stripped of EXIF metadata by default (removing GPS location and
 * camera details) unless the uploader explicitly opts in with `retainExif`.
 * A lightweight virus scan rejects the EICAR test signature and can be
 * replaced by a stronger scanner at the deployment boundary.
 */

export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

export const ALLOWED_MEDIA_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "application/pdf",
  "text/plain",
  "application/octet-stream",
]);

/** Bytes that antivirus test suites use to prove scanning is wired in. */
const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

export interface ScanResult {
  infected: boolean;
  reason?: string;
}

/** Scans raw bytes for known malicious signatures. */
export function scanForViruses(bytes: Buffer): ScanResult {
  const text = bytes.toString("latin1");
  if (text.includes(EICAR)) return { infected: true, reason: "EICAR-Test-Signature" };
  return { infected: false };
}

export function assertSafeUpload(bytes: Buffer, mediaType: string): void {
  if (!ALLOWED_MEDIA_TYPES.has(mediaType.toLowerCase())) {
    throw new BadRequestError(`unsupported mediaType: ${mediaType}`);
  }
  const scan = scanForViruses(bytes);
  if (scan.infected) {
    throw new HttpError(422, `file rejected by virus scanner: ${scan.reason ?? "infected"}`);
  }
}

/** Removes APP1/Exif segments from a JPEG without re-encoding the image. */
function stripJpegExif(input: Buffer): { bytes: Buffer; stripped: boolean } {
  if (input.length < 4 || input[0] !== 0xff || input[1] !== 0xd8) return { bytes: input, stripped: false };
  const chunks: Buffer[] = [input.subarray(0, 2)];
  let offset = 2;
  let stripped = false;

  while (offset + 4 <= input.length) {
    if (input[offset] !== 0xff) break;
    // Skip fill bytes.
    while (offset < input.length && input[offset] === 0xff) offset++;
    if (offset >= input.length) break;
    const marker = input[offset]!;
    offset++;
    if (marker === 0xd9 || marker === 0xda) {
      // End of image or start of scan: copy everything remaining verbatim.
      chunks.push(input.subarray(offset - 2));
      offset = input.length;
      break;
    }
    if (marker >= 0xd0 && marker <= 0xd7) {
      chunks.push(Buffer.from([0xff, marker]));
      continue;
    }
    if (offset + 2 > input.length) break;
    const length = input.readUInt16BE(offset);
    if (length < 2 || offset + length > input.length) {
      // Malformed segment: keep the rest untouched rather than corrupting it.
      chunks.push(input.subarray(offset - 2));
      offset = input.length;
      break;
    }
    const payloadStart = offset + 2;
    const payload = input.subarray(payloadStart, offset + length);
    const isExif = marker === 0xe1 && payload.length >= 6 && payload.subarray(0, 6).toString("latin1") === "Exif\0\0";
    if (isExif) {
      stripped = true;
    } else {
      chunks.push(input.subarray(offset - 2, offset + length));
    }
    offset += length;
  }
  if (offset < input.length) chunks.push(input.subarray(offset));
  return { bytes: stripped ? Buffer.concat(chunks) : input, stripped };
}

/** Removes eXIf chunks from a PNG. */
function stripPngExif(input: Buffer): { bytes: Buffer; stripped: boolean } {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (input.length < 8 || !input.subarray(0, 8).equals(signature)) return { bytes: input, stripped: false };
  const chunks: Buffer[] = [input.subarray(0, 8)];
  let offset = 8;
  let stripped = false;
  while (offset + 12 <= input.length) {
    const length = input.readUInt32BE(offset);
    const total = 12 + length;
    if (offset + total > input.length) break;
    const type = input.subarray(offset + 4, offset + 8).toString("latin1");
    if (type === "eXIf") {
      stripped = true;
    } else {
      chunks.push(input.subarray(offset, offset + total));
    }
    offset += total;
  }
  if (offset < input.length) chunks.push(input.subarray(offset));
  return { bytes: stripped ? Buffer.concat(chunks) : input, stripped };
}

/** Removes location/camera metadata from photos unless the operator opted in. */
export function stripExif(
  input: Buffer,
  mediaType: string,
  retainExif = false,
): { bytes: Buffer; stripped: boolean } {
  if (retainExif) return { bytes: input, stripped: false };
  const type = mediaType.toLowerCase();
  if (type === "image/jpeg" || type === "image/jpg") return stripJpegExif(input);
  if (type === "image/png") return stripPngExif(input);
  return { bytes: input, stripped: false };
}

export function serializeMediaError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
