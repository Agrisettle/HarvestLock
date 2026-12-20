import { createHash, randomBytes } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { pool } from "./db/pool.js";
import { BadRequestError, HttpError, NotFoundError } from "./errors.js";
import { MAX_PHOTO_BYTES, ALLOWED_MEDIA_TYPES, assertSafeUpload, stripExif } from "./media.js";
import type { ObjectStore } from "./objectStore.js";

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

  const id = input.lotId ?? generateLotId();
  try {
    const { rows } = await pool.query<LotRow>(
      `INSERT INTO warehouse_lots
         (id, idempotency_key, request_hash, crop, grade_index, weight_kg, moisture_pct,
          bag_count, bag_weights_kg, warehouse_address, contract_id, photo_hashes, photos)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13::jsonb)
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
