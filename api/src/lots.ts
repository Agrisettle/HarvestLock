import { createHash, randomBytes } from "node:crypto";
import { Address, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { pool } from "./db/pool.js";
import { BadRequestError, HttpError, NotFoundError, ServiceUnavailableError } from "./errors.js";
import { MAX_PHOTO_BYTES, ALLOWED_MEDIA_TYPES, assertSafeUpload, stripExif } from "./media.js";
import type { ObjectStore } from "./objectStore.js";
import { getCommitment } from "./stellar/client.js";
import { getCachedGradeSchedule } from "./db/commitments.js";
import { buildInvokeTransaction } from "./stellar/tx.js";

const sha256Hex = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export interface LotPhoto {
  sha256: string;
  fileName: string;
  mediaType: string;
  sizeBytes: number;
  exifStripped: boolean;
}

export interface LotRow {
  id: string;
  idempotency_key: string;
  request_hash: string;
  crop: string;
  grade_index: number;
  weight_kg: string | number;
  moisture_pct: string | number | null;
  bag_count: number;
  bag_weights_kg: number[];
  warehouse_address: string | null;
  contract_id: string | null;
  bound_contract_id: string | null;
  photo_hashes: string[];
  photos: LotPhoto[];
  status: "draft" | "confirmed" | "void";
  receipt_id: string | null;
  amended_at: Date | null;
  confirmed_at: Date | null;
  confirmed_by: string | null;
  voided_at: Date | null;
  void_reason: string | null;
  chain_state: "unregistered" | "register_pending" | "registered" | "amended" | "confirmed" | "voided" | "failed";
  chain_tx_hash: string | null;
  chain_receipt_id: string | null;
  chain_updated_at: Date | null;
  created_at: Date;
}

export interface SerializedLot {
  id: string;
  lotId: string;
  crop: string;
  gradeIndex: number;
  weightKg: number;
  moisturePct: number | null;
  bagCount: number;
  bagWeightsKg: number[];
  warehouseAddress: string | null;
  contractId: string | null;
  boundContractId: string | null;
  photoHashes: string[];
  photos: LotPhoto[];
  status: "draft" | "confirmed" | "void";
  receiptId: string | null;
  amendedAt: string | null;
  confirmedAt: string | null;
  confirmedBy: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  chainState: string;
  chainTxHash: string | null;
  chainReceiptId: string | null;
  chainUpdatedAt: string | null;
  createdAt: string;
}

export function serializeLot(row: LotRow): SerializedLot {
  return {
    id: row.id,
    lotId: row.id,
    crop: row.crop,
    gradeIndex: row.grade_index,
    weightKg: Number(row.weight_kg),
    moisturePct: row.moisture_pct === null ? null : Number(row.moisture_pct),
    bagCount: row.bag_count,
    bagWeightsKg: row.bag_weights_kg ?? [],
    warehouseAddress: row.warehouse_address,
    contractId: row.contract_id,
    boundContractId: row.bound_contract_id,
    photoHashes: row.photo_hashes ?? [],
    photos: row.photos ?? [],
    status: row.status ?? "draft",
    receiptId: row.receipt_id ?? row.id,
    amendedAt: row.amended_at ? new Date(row.amended_at).toISOString() : null,
    confirmedAt: row.confirmed_at ? new Date(row.confirmed_at).toISOString() : null,
    confirmedBy: row.confirmed_by ?? null,
    voidedAt: row.voided_at ? new Date(row.voided_at).toISOString() : null,
    voidReason: row.void_reason ?? null,
    chainState: row.chain_state ?? "unregistered",
    chainTxHash: row.chain_tx_hash ?? null,
    chainReceiptId: row.chain_receipt_id ?? null,
    chainUpdatedAt: row.chain_updated_at ? new Date(row.chain_updated_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

function positiveNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new BadRequestError(`${field} must be a positive number`);
  }
  return value;
}

function parsePhotos(value: unknown): Array<{ fileName: string; mediaType: string; bytes: Buffer; retainExif: boolean }> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new BadRequestError("photos must be an array");
  if (value.length > 20) throw new BadRequestError("at most 20 photos are allowed per lot");
  return value.map((raw, i) => {
    const p = raw as Record<string, unknown>;
    const fileName = typeof p?.fileName === "string" ? p.fileName.trim() : "";
    const mediaType = typeof p?.mediaType === "string" ? p.mediaType.trim().toLowerCase() : "";
    if (!fileName) throw new BadRequestError(`photos[${i}].fileName is required`);
    if (!ALLOWED_MEDIA_TYPES.has(mediaType)) throw new BadRequestError(`photos[${i}].mediaType is unsupported: ${mediaType}`);
    if (typeof p?.contentBase64 !== "string" || p.contentBase64.length === 0 || !BASE64.test(p.contentBase64)) {
      throw new BadRequestError(`photos[${i}].contentBase64 must be base64-encoded file bytes`);
    }
    const bytes = Buffer.from(p.contentBase64, "base64");
    if (bytes.length === 0) throw new BadRequestError(`photos[${i}] is empty`);
    if (bytes.length > MAX_PHOTO_BYTES) throw new BadRequestError(`photos[${i}] is larger than ${MAX_PHOTO_BYTES} bytes`);
    return { fileName, mediaType, bytes, retainExif: p?.retainExif === true };
  });
}

export interface ParsedLotInput {
  idempotencyKey: string;
  lotId: string | null;
  crop: string;
  gradeIndex: number;
  weightKg: number;
  moisturePct: number | null;
  bagCount: number;
  bagWeightsKg: number[];
  warehouseAddress: string | null;
  contractId: string | null;
  photos: Array<{ fileName: string; mediaType: string; bytes: Buffer; retainExif: boolean }>;
  requestHash: string;
}

export function parseLotInput(body: Record<string, unknown>): ParsedLotInput {
  if (typeof body.idempotencyKey !== "string" || body.idempotencyKey.trim().length < 8) {
    throw new BadRequestError("idempotencyKey is required and must be at least 8 characters");
  }
  const idempotencyKey = body.idempotencyKey.trim();
  if (idempotencyKey.length > 200) throw new BadRequestError("idempotencyKey is too long");

  const crop = typeof body.crop === "string" ? body.crop.trim() : "";
  if (!crop) throw new BadRequestError("crop is required");
  if (crop.length > 80) throw new BadRequestError("crop is longer than 80 characters");

  const rawGrade = body.gradeIndex ?? body.grade;
  if (typeof rawGrade !== "number" || !Number.isInteger(rawGrade) || rawGrade < 0) {
    throw new BadRequestError("gradeIndex must be a non-negative integer");
  }

  let lotId: string | null = null;
  if (body.lotId !== undefined && body.lotId !== null) {
    if (typeof body.lotId !== "string" || body.lotId.trim().length < 4 || body.lotId.trim().length > 80) {
      throw new BadRequestError("lotId must be a string of 4 to 80 characters");
    }
    lotId = body.lotId.trim();
  }

  const rawBags = body.bagWeightsKg ?? body.weights ?? body.bags;
  let bagWeightsKg: number[] = [];
  if (rawBags !== undefined && rawBags !== null) {
    if (!Array.isArray(rawBags)) throw new BadRequestError("bagWeightsKg must be an array of weights");
    bagWeightsKg = rawBags.map((bag, i) => {
      const w = typeof bag === "object" && bag !== null ? (bag as { weightKg?: unknown }).weightKg : bag;
      return positiveNumber(w, `bagWeightsKg[${i}]`);
    });
  }

  let weightKg: number;
  let bagCount: number;
  if (bagWeightsKg.length > 0) {
    if (bagWeightsKg.length > 500) throw new BadRequestError("at most 500 bags are allowed per intake");
    weightKg = bagWeightsKg.reduce((sum, w) => sum + w, 0);
    if (body.bagCount !== undefined) {
      if (typeof body.bagCount !== "number" || !Number.isInteger(body.bagCount) || body.bagCount < bagWeightsKg.length) {
        throw new BadRequestError("bagCount must be an integer no smaller than the number of bag weights");
      }
      bagCount = body.bagCount;
    } else {
      bagCount = bagWeightsKg.length;
    }
  } else {
    weightKg = positiveNumber(body.weightKg ?? body.batchWeightKg, "weightKg (or batchWeightKg)");
    if (body.bagCount === undefined) {
      bagCount = 1;
    } else {
      if (typeof body.bagCount !== "number" || !Number.isInteger(body.bagCount) || body.bagCount <= 0) {
        throw new BadRequestError("bagCount must be a positive integer");
      }
      bagCount = body.bagCount;
    }
  }
  weightKg = Math.round(weightKg * 1000) / 1000;
  if (weightKg <= 0) throw new BadRequestError("total lot weight must be positive");

  let moisturePct: number | null = null;
  if (body.moisturePct !== undefined && body.moisturePct !== null && body.moisturePct !== "") {
    const m = typeof body.moisturePct === "number" ? body.moisturePct : Number(body.moisturePct);
    if (!Number.isFinite(m) || m < 0 || m > 100) {
      throw new BadRequestError("moisturePct must be a number from 0 to 100");
    }
    moisturePct = Math.round(m * 100) / 100;
  }

  let warehouseAddress: string | null = null;
  if (body.warehouseAddress !== undefined && body.warehouseAddress !== null && body.warehouseAddress !== "") {
    if (typeof body.warehouseAddress !== "string" || !StrKey.isValidEd25519PublicKey(body.warehouseAddress)) {
      throw new BadRequestError("warehouseAddress must be a valid Stellar public key");
    }
    warehouseAddress = body.warehouseAddress;
  }

  let contractId: string | null = null;
  if (body.contractId !== undefined && body.contractId !== null && body.contractId !== "") {
    if (typeof body.contractId !== "string" || !StrKey.isValidContract(body.contractId)) {
      throw new BadRequestError("contractId must be a valid Stellar contract ID");
    }
    contractId = body.contractId;
  }

  const photos = parsePhotos(body.photos);
  // Hash the normalized request content, ignoring key order, so an exact
  // retry is idempotent while a changed payload under the same key conflicts.
  const requestHash = sha256Hex(
    JSON.stringify(
      canonical({
        crop,
        gradeIndex: rawGrade,
        weightKg,
        moisturePct,
        bagCount,
        bagWeightsKg,
        warehouseAddress,
        contractId,
        lotId,
        photos: parsePhotosForHash(body.photos),
      }),
    ),
  );

  return {
    idempotencyKey,
    lotId,
    crop,
    gradeIndex: rawGrade,
    weightKg,
    moisturePct,
    bagCount,
    bagWeightsKg,
    warehouseAddress,
    contractId,
    photos,
    requestHash,
  };
}

function parsePhotosForHash(value: unknown): unknown {
  if (!Array.isArray(value)) return [];
  return value.map((raw) => {
    const p = raw as Record<string, unknown>;
    return {
      fileName: p?.fileName,
      mediaType: p?.mediaType,
      contentBase64: p?.contentBase64,
      retainExif: p?.retainExif === true,
    };
  });
}

function generateLotId(): string {
  return `LOT-${randomBytes(5).toString("hex").toUpperCase()}`;
}

function generateReceiptId(): string {
  return `RCPT-${randomBytes(6).toString("hex").toUpperCase()}`;
}

/**
 * Validates a lot grade index against the commitment's grade table. Reads
 * the cached grade schedule first; commitments cached before the schedule
 * was stored fall back to a live chain read.
 */
export async function assertGradeInSchedule(contractId: string, gradeIndex: number): Promise<void> {
  let schedule = await getCachedGradeSchedule(contractId);
  if (!schedule) {
    const commitment = await getCommitment(contractId);
    schedule = commitment.grade_price_bps;
  }
  if (!Array.isArray(schedule) || schedule.length === 0) {
    throw new BadRequestError(`commitment ${contractId} has no grade table configured`);
  }
  if (gradeIndex < 0 || gradeIndex >= schedule.length) {
    throw new BadRequestError(
      `gradeIndex ${gradeIndex} is not in commitment ${contractId}'s grade table (valid: 0..${schedule.length - 1})`,
    );
  }
}

async function findByIdempotencyKey(key: string): Promise<LotRow | null> {
  const { rows } = await pool.query<LotRow>(`SELECT * FROM warehouse_lots WHERE idempotency_key = $1`, [key]);
  return rows[0] ?? null;
}

export async function getLot(lotId: string): Promise<SerializedLot | null> {
  const { rows } = await pool.query<LotRow>(`SELECT * FROM warehouse_lots WHERE id = $1`, [lotId]);
  return rows[0] ? serializeLot(rows[0]) : null;
}

export async function listLots(filters: {
  contractId?: string;
  warehouseAddress?: string;
  unbound?: boolean;
  crop?: string;
} = {}): Promise<SerializedLot[]> {
  const conditions: string[] = [];
  const values: unknown[] = [];
  if (filters.contractId) {
    values.push(filters.contractId);
    conditions.push(`(contract_id = $${values.length} OR contract_id IS NULL)`);
  }
  if (filters.warehouseAddress) {
    values.push(filters.warehouseAddress);
    conditions.push(`warehouse_address = $${values.length}`);
  }
  if (filters.unbound) conditions.push(`bound_contract_id IS NULL`);
  if (filters.crop) {
    values.push(filters.crop);
    conditions.push(`lower(crop) = lower($${values.length})`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await pool.query<LotRow>(
    `SELECT * FROM warehouse_lots ${where} ORDER BY created_at DESC, id DESC LIMIT 500`,
    values,
  );
  return rows.map(serializeLot);
}

export async function createLot(
  body: Record<string, unknown>,
  objectStore: ObjectStore,
): Promise<{ lot: SerializedLot; replayed: boolean }> {
  const input = parseLotInput(body);

  const existing = await findByIdempotencyKey(input.idempotencyKey);
  if (existing) {
    if (existing.request_hash !== input.requestHash) {
      throw new HttpError(409, `idempotencyKey ${input.idempotencyKey} was already used with a different lot payload`);
    }
    return { lot: serializeLot(existing), replayed: true };
  }

  const photos: LotPhoto[] = [];
  for (const photo of input.photos) {
    assertSafeUpload(photo.bytes, photo.mediaType);
    const processed = stripExif(photo.bytes, photo.mediaType, photo.retainExif);
    const hash = sha256Hex(processed.bytes);
    await objectStore.put(hash, processed.bytes, photo.mediaType);
    photos.push({
      sha256: hash,
      fileName: photo.fileName,
      mediaType: photo.mediaType,
      sizeBytes: processed.bytes.length,
      exifStripped: processed.stripped,
    });
  }

  if (input.contractId) {
    await assertGradeInSchedule(input.contractId, input.gradeIndex);
  }

  const id = input.lotId ?? generateLotId();
  const receiptId = generateReceiptId();
  try {
    const { rows } = await pool.query<LotRow>(
      `INSERT INTO warehouse_lots
         (id, idempotency_key, request_hash, crop, grade_index, weight_kg, moisture_pct,
          bag_count, bag_weights_kg, warehouse_address, contract_id, photo_hashes, photos,
          receipt_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13::jsonb, $14)
       RETURNING *`,
      [
        id,
        input.idempotencyKey,
        input.requestHash,
        input.crop,
        input.gradeIndex,
        input.weightKg,
        input.moisturePct,
        input.bagCount,
        JSON.stringify(input.bagWeightsKg),
        input.warehouseAddress,
        input.contractId,
        photos.map((p) => p.sha256),
        JSON.stringify(photos),
        receiptId,
      ],
    );
    return { lot: serializeLot(rows[0]!), replayed: false };
  } catch (err) {
    const pg = err as { code?: string; constraint?: string };
    if (pg.code === "23505" && pg.constraint?.includes("idempotency")) {
      const raced = await findByIdempotencyKey(input.idempotencyKey);
      if (raced) {
        if (raced.request_hash !== input.requestHash) {
          throw new HttpError(409, `idempotencyKey ${input.idempotencyKey} was already used with a different lot payload`);
        }
        return { lot: serializeLot(raced), replayed: true };
      }
    }
    if (pg.code === "23505") throw new HttpError(409, `lot id ${id} already exists`);
    throw err;
  }
}

/**
 * Binds a lot to the commitment whose delivery is being confirmed. The bind
 * is atomic: a lot already pledged elsewhere is rejected with a clear 409.
 * Rebuilding for the same commitment is allowed (idempotent), so a failed
 * sign/submit can be retried without losing the lot.
 */
export async function bindLotForDelivery(
  lotId: string,
  contractId: string,
  expected: { crop?: string; gradeIndex?: number; weightKg?: number } = {},
): Promise<SerializedLot> {
  const current = await getLot(lotId);
  if (!current) throw new NotFoundError(`lot ${lotId} was not found`);
  if (current.status === "void") {
    throw new HttpError(409, `lot ${lotId} is void and cannot be pledged to a commitment`);
  }
  if (current.boundContractId && current.boundContractId !== contractId) {
    throw new HttpError(
      409,
      `lot ${lotId} is already bound to commitment ${current.boundContractId}; one lot cannot be pledged twice`,
    );
  }
  if (current.contractId && current.contractId !== contractId) {
    throw new HttpError(409, `lot ${lotId} belongs to commitment ${current.contractId}, not ${contractId}`);
  }
  if (expected.crop !== undefined && current.crop.toLowerCase() !== expected.crop.trim().toLowerCase()) {
    throw new HttpError(409, `lot ${lotId} crop "${current.crop}" does not match commitment crop "${expected.crop}"`);
  }
  if (expected.gradeIndex !== undefined && current.gradeIndex !== expected.gradeIndex) {
    throw new HttpError(
      409,
      `lot ${lotId} grade ${current.gradeIndex} does not match the requested grade ${expected.gradeIndex}`,
    );
  }
  if (expected.weightKg !== undefined && Math.abs(current.weightKg - expected.weightKg) > 0.001) {
    throw new HttpError(
      409,
      `lot ${lotId} weight ${current.weightKg} kg does not match the delivered quantity ${expected.weightKg}`,
    );
  }
  if (current.boundContractId === contractId) return current;

  const { rows } = await pool.query<LotRow>(
    `UPDATE warehouse_lots
     SET bound_contract_id = $1
     WHERE id = $2 AND bound_contract_id IS NULL
     RETURNING *`,
    [contractId, lotId],
  );
  if (rows[0]) return serializeLot(rows[0]);
  // A concurrent request bound it first.
  const latest = await getLot(lotId);
  if (latest?.boundContractId === contractId) return latest;
  if (latest?.boundContractId) {
    throw new HttpError(
      409,
      `lot ${lotId} is already bound to commitment ${latest.boundContractId}; one lot cannot be pledged twice`,
    );
  }
  throw new NotFoundError(`lot ${lotId} was not found`);
}

// ---------------------------------------------------------------------------
// #532: graded lot receipt lifecycle: amend before confirmation, confirm,
// void with reason, on-chain registration XDR, and chain-event mirroring.
// ---------------------------------------------------------------------------

async function storeProcessedPhotos(
  photos: Array<{ fileName: string; mediaType: string; bytes: Buffer; retainExif: boolean }>,
  objectStore: ObjectStore,
): Promise<LotPhoto[]> {
  const stored: LotPhoto[] = [];
  for (const photo of photos) {
    assertSafeUpload(photo.bytes, photo.mediaType);
    const processed = stripExif(photo.bytes, photo.mediaType, photo.retainExif);
    const hash = sha256Hex(processed.bytes);
    await objectStore.put(hash, processed.bytes, photo.mediaType);
    stored.push({
      sha256: hash,
      fileName: photo.fileName,
      mediaType: photo.mediaType,
      sizeBytes: processed.bytes.length,
      exifStripped: processed.stripped,
    });
  }
  return stored;
}

function parseMoisture(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const m = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(m) || m < 0 || m > 100) {
    throw new BadRequestError("moisturePct must be a number from 0 to 100");
  }
  return Math.round(m * 100) / 100;
}

/**
 * Amends a lot while it is still a draft (before confirmation). Confirmed
 * and void lots are immutable. Re-validates the grade against the
 * commitment's grade table whenever a commitment is associated.
 */
export async function amendLot(
  lotId: string,
  body: Record<string, unknown>,
  objectStore: ObjectStore,
): Promise<SerializedLot> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: existingRows } = await client.query<LotRow>(
      "SELECT * FROM warehouse_lots WHERE id = $1 FOR UPDATE",
      [lotId],
    );
    const existing = existingRows[0];
    if (!existing) {
      await client.query("ROLLBACK");
      throw new NotFoundError(`lot ${lotId} was not found`);
    }
    if (existing.status !== "draft") {
      await client.query("ROLLBACK");
      throw new HttpError(409, `lot ${lotId} is ${existing.status}; only a draft lot can be amended before confirmation`);
    }

    const crop = body.crop !== undefined
      ? (typeof body.crop === "string" ? body.crop.trim() : "")
      : existing.crop;
    if (!crop) throw new BadRequestError("crop is required");
    if (crop.length > 80) throw new BadRequestError("crop is longer than 80 characters");

    const rawGrade = body.gradeIndex ?? body.grade;
    const gradeIndex = rawGrade !== undefined
      ? rawGrade
      : existing.grade_index;
    if (typeof gradeIndex !== "number" || !Number.isInteger(gradeIndex) || gradeIndex < 0) {
      throw new BadRequestError("gradeIndex must be a non-negative integer");
    }

    let bagWeightsKg = existing.bag_weights_kg ?? [];
    let weightKg = Number(existing.weight_kg);
    let bagCount = existing.bag_count;
    const rawBags = body.bagWeightsKg ?? body.weights ?? body.bags;
    if (rawBags !== undefined && rawBags !== null) {
      if (!Array.isArray(rawBags)) throw new BadRequestError("bagWeightsKg must be an array of weights");
      bagWeightsKg = rawBags.map((bag, i) => {
        const w = typeof bag === "object" && bag !== null ? (bag as { weightKg?: unknown }).weightKg : bag;
        return positiveNumber(w, `bagWeightsKg[${i}]`);
      });
      if (bagWeightsKg.length > 500) throw new BadRequestError("at most 500 bags are allowed per intake");
      weightKg = bagWeightsKg.reduce((sum, w) => sum + w, 0);
      if (body.bagCount !== undefined) {
        if (typeof body.bagCount !== "number" || !Number.isInteger(body.bagCount) || body.bagCount < bagWeightsKg.length) {
          throw new BadRequestError("bagCount must be an integer no smaller than the number of bag weights");
        }
        bagCount = body.bagCount;
      } else {
        bagCount = bagWeightsKg.length;
      }
    } else {
      if (body.weightKg !== undefined || body.batchWeightKg !== undefined) {
        weightKg = positiveNumber(body.weightKg ?? body.batchWeightKg, "weightKg (or batchWeightKg)");
      }
      if (body.bagCount !== undefined) {
        if (typeof body.bagCount !== "number" || !Number.isInteger(body.bagCount) || body.bagCount <= 0) {
          throw new BadRequestError("bagCount must be a positive integer");
        }
        bagCount = body.bagCount;
      }
    }
    weightKg = Math.round(weightKg * 1000) / 1000;
    if (weightKg <= 0) throw new BadRequestError("total lot weight must be positive");

    const moisturePct = body.moisturePct !== undefined ? parseMoisture(body.moisturePct) : existing.moisture_pct === null ? null : Number(existing.moisture_pct);

    let warehouseAddress = existing.warehouse_address;
    if (body.warehouseAddress !== undefined) {
      if (body.warehouseAddress === null || body.warehouseAddress === "") {
        warehouseAddress = null;
      } else if (typeof body.warehouseAddress !== "string" || !StrKey.isValidEd25519PublicKey(body.warehouseAddress)) {
        throw new BadRequestError("warehouseAddress must be a valid Stellar public key");
      } else {
        warehouseAddress = body.warehouseAddress;
      }
    }

    let contractId = existing.contract_id;
    if (body.contractId !== undefined) {
      if (body.contractId === null || body.contractId === "") {
        contractId = null;
      } else if (typeof body.contractId !== "string" || !StrKey.isValidContract(body.contractId)) {
        throw new BadRequestError("contractId must be a valid Stellar contract ID");
      } else {
        contractId = body.contractId;
      }
    }

    let photos = existing.photos ?? [];
    if (body.photos !== undefined) {
      photos = await storeProcessedPhotos(parsePhotos(body.photos), objectStore);
    }
    if (contractId) await assertGradeInSchedule(contractId, gradeIndex);

    const requestHash = sha256Hex(
      JSON.stringify(
        canonical({
          crop,
          gradeIndex,
          weightKg,
          moisturePct,
          bagCount,
          bagWeightsKg,
          warehouseAddress,
          contractId,
          photos: photos.map((p) => p.sha256),
        }),
      ),
    );

    const { rows } = await client.query<LotRow>(
      `UPDATE warehouse_lots
       SET crop = $2, grade_index = $3, weight_kg = $4, moisture_pct = $5,
           bag_count = $6, bag_weights_kg = $7::jsonb, warehouse_address = $8,
           contract_id = $9, photos = $10::jsonb, photo_hashes = $11,
           request_hash = $12, amended_at = now()
       WHERE id = $1
       RETURNING *`,
      [
        lotId,
        crop,
        gradeIndex,
        weightKg,
        moisturePct,
        bagCount,
        JSON.stringify(bagWeightsKg),
        warehouseAddress,
        contractId,
        JSON.stringify(photos),
        photos.map((p) => p.sha256),
        requestHash,
      ],
    );
    await client.query("COMMIT");
    if (!rows[0]) throw new Error("lot amendment returned no row");
    return serializeLot(rows[0]);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Confirms a draft lot and returns the receipt id to bind to a commitment. */
export async function confirmLot(lotId: string, confirmedBy?: string | null): Promise<SerializedLot> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: existingRows } = await client.query<LotRow>(
      "SELECT * FROM warehouse_lots WHERE id = $1 FOR UPDATE",
      [lotId],
    );
    const existing = existingRows[0];
    if (!existing) {
      await client.query("ROLLBACK");
      throw new NotFoundError(`lot ${lotId} was not found`);
    }
    if (existing.status === "void") {
      await client.query("ROLLBACK");
      throw new HttpError(409, `lot ${lotId} is void and cannot be confirmed`);
    }
    if (existing.status === "confirmed") {
      await client.query("COMMIT");
      return serializeLot(existing);
    }
    if (existing.contract_id) {
      await assertGradeInSchedule(existing.contract_id, existing.grade_index);
    }
    const receiptId = existing.receipt_id ?? generateReceiptId();
    const { rows } = await client.query<LotRow>(
      `UPDATE warehouse_lots
       SET status = 'confirmed', confirmed_at = now(), confirmed_by = $2,
           receipt_id = COALESCE(receipt_id, $3)
       WHERE id = $1 AND status = 'draft'
       RETURNING *`,
      [lotId, confirmedBy ?? null, receiptId],
    );
    await client.query("COMMIT");
    if (!rows[0]) throw new Error("lot confirmation returned no row");
    return serializeLot(rows[0]);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Voids a lot with a mandatory reason. A lot bound to a commitment cannot be voided. */
export async function voidLot(lotId: string, reason: string): Promise<SerializedLot> {
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  if (!trimmed) throw new BadRequestError("reason is required to void a lot");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: existingRows } = await client.query<LotRow>(
      "SELECT * FROM warehouse_lots WHERE id = $1 FOR UPDATE",
      [lotId],
    );
    const existing = existingRows[0];
    if (!existing) {
      await client.query("ROLLBACK");
      throw new NotFoundError(`lot ${lotId} was not found`);
    }
    if (existing.status === "void") {
      await client.query("ROLLBACK");
      throw new HttpError(409, `lot ${lotId} is already void`);
    }
    if (existing.bound_contract_id) {
      await client.query("ROLLBACK");
      throw new HttpError(409, `lot ${lotId} is bound to commitment ${existing.bound_contract_id} and cannot be voided`);
    }
    const { rows } = await client.query<LotRow>(
      `UPDATE warehouse_lots
       SET status = 'void', voided_at = now(), void_reason = $2
       WHERE id = $1
       RETURNING *`,
      [lotId, trimmed],
    );
    await client.query("COMMIT");
    if (!rows[0]) throw new Error("lot void returned no row");
    return serializeLot(rows[0]);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Builds the unsigned receipt-registry `register_lot` invocation once the
 * contract exists. Configure it with RECEIPT_REGISTRY_CONTRACT_ID; the
 * method/argument order is the documented interface for that contract:
 *   register_lot(warehouse, receipt_id, crop, grade_index, weight_grams,
 *                moisture_bps, bag_count, photo_hashes, commitment)
 */
export async function buildLotRegisterTx(
  lotId: string,
  opts: { sourcePublicKey: string },
): Promise<{ xdr: string; receiptId: string; contractId: string; method: string }> {
  const lot = await getLot(lotId);
  if (!lot) throw new NotFoundError(`lot ${lotId} was not found`);
  if (lot.status === "void") throw new HttpError(409, `lot ${lotId} is void and cannot be registered`);
  if (lot.status !== "confirmed") {
    throw new HttpError(409, `lot ${lotId} must be confirmed before it can be registered on chain`);
  }
  if (!lot.warehouseAddress) throw new BadRequestError("lot has no warehouseAddress for the on-chain receipt");
  const commitment = lot.boundContractId ?? lot.contractId;
  if (!commitment) throw new BadRequestError("lot must be associated with a commitment before registration");
  const registryContractId = process.env.RECEIPT_REGISTRY_CONTRACT_ID?.trim();
  if (!registryContractId || !StrKey.isValidContract(registryContractId)) {
    throw new ServiceUnavailableError("RECEIPT_REGISTRY_CONTRACT_ID is not configured");
  }
  const weightGrams = BigInt(Math.round(lot.weightKg * 1000));
  const moistureBps = Math.round((lot.moisturePct ?? 0) * 100);
  const args = [
    new Address(lot.warehouseAddress).toScVal(),
    nativeToScVal(lot.receiptId ?? lot.id, { type: "string" }),
    nativeToScVal(lot.crop, { type: "string" }),
    nativeToScVal(lot.gradeIndex, { type: "u32" }),
    nativeToScVal(weightGrams, { type: "u64" }),
    nativeToScVal(moistureBps, { type: "u32" }),
    nativeToScVal(lot.bagCount, { type: "u32" }),
    xdr.ScVal.scvVec(lot.photoHashes.map((hash) => nativeToScVal(hash, { type: "string" }))),
    new Address(commitment).toScVal(),
  ];
  const unsignedXdr = await buildInvokeTransaction({
    contractId: registryContractId,
    method: "register_lot",
    sourcePublicKey: opts.sourcePublicKey,
    args,
  });
  return { xdr: unsignedXdr, receiptId: lot.receiptId ?? lot.id, contractId: registryContractId, method: "register_lot" };
}

export type LotChainEventType = "registered" | "amended" | "confirmed" | "voided";

export interface LotChainEventInput {
  lotId: string;
  type: LotChainEventType;
  txHash?: string | null;
  receiptId?: string | null;
  reason?: string | null;
  payload?: Record<string, unknown>;
}

const CHAIN_EVENT_TYPES = new Set<LotChainEventType>(["registered", "amended", "confirmed", "voided"]);

/**
 * Mirrors an observed receipt-registry chain event onto the local lot. The
 * unique (lot, type, tx_hash) index makes replaying the same event a no-op.
 */
export async function mirrorLotChainEvent(input: LotChainEventInput): Promise<SerializedLot> {
  if (!CHAIN_EVENT_TYPES.has(input.type)) {
    throw new BadRequestError(`unsupported lot chain event type: ${String(input.type)}`);
  }
  const txHash = input.txHash ? input.txHash.toLowerCase() : null;
  if (txHash !== null && !/^[0-9a-f]{64}$/.test(txHash)) {
    throw new BadRequestError("txHash must be 64 hexadecimal characters");
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: existingRows } = await client.query<LotRow>(
      "SELECT * FROM warehouse_lots WHERE id = $1 FOR UPDATE",
      [input.lotId],
    );
    const existing = existingRows[0];
    if (!existing) {
      await client.query("ROLLBACK");
      throw new NotFoundError(`lot ${input.lotId} was not found`);
    }
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO lot_chain_events (lot_id, event_type, tx_hash, receipt_id, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [input.lotId, input.type, txHash, input.receiptId ?? null, JSON.stringify(input.payload ?? {})],
    );
    if (!inserted.rows[0]) {
      await client.query("COMMIT");
      return serializeLot(existing);
    }
    const chainState = input.type === "registered"
      ? "registered"
      : input.type === "amended"
        ? "amended"
        : input.type === "confirmed"
          ? "confirmed"
          : "voided";
    const { rows } = await client.query<LotRow>(
      `UPDATE warehouse_lots
       SET chain_state = $2,
           chain_tx_hash = COALESCE($3, chain_tx_hash),
           chain_receipt_id = COALESCE($4, chain_receipt_id),
           chain_updated_at = now(),
           status = CASE WHEN $2 = 'voided' THEN 'void' ELSE status END,
           voided_at = CASE WHEN $2 = 'voided' THEN COALESCE(voided_at, now()) ELSE voided_at END,
           void_reason = CASE WHEN $2 = 'voided' THEN COALESCE(void_reason, $5) ELSE void_reason END
       WHERE id = $1
       RETURNING *`,
      [input.lotId, chainState, txHash, input.receiptId ?? existing.receipt_id, input.reason ?? null],
    );
    await client.query("COMMIT");
    if (!rows[0]) throw new Error("lot chain event update returned no row");
    return serializeLot(rows[0]);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function getLotChainEvents(lotId: string): Promise<Array<Record<string, unknown>>> {
  const { rows } = await pool.query<{
    id: string;
    lot_id: string;
    event_type: string;
    tx_hash: string | null;
    receipt_id: string | null;
    payload: Record<string, unknown>;
    observed_at: Date;
  }>(
    "SELECT * FROM lot_chain_events WHERE lot_id = $1 ORDER BY observed_at ASC, id ASC",
    [lotId],
  );
  return rows.map((row) => ({
    id: row.id,
    lotId: row.lot_id,
    type: row.event_type,
    txHash: row.tx_hash,
    receiptId: row.receipt_id,
    payload: row.payload,
    observedAt: new Date(row.observed_at).toISOString(),
  }));
}
