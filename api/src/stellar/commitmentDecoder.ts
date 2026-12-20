import { ConfigurationError } from "../errors.js";

export interface Commitment {
  schema_version?: number;
  buyer: string;
  cooperative: string;
  warehouse_operator: string;
  token: string;
  total_amount: bigint;
  advance1_bps: number;
  advance2_bps: number;
  claim_window_secs: bigint;
  remainder_window_secs: bigint;
  status: string;
  created_at: bigint;
  delivery_deadline: bigint;
  advance1_deadline: bigint;
  advance1_claimed: boolean;
  advance1_expired: boolean;
  advance2_deadline: bigint;
  advance2_claimed: boolean;
  advance2_expired: boolean;
  remainder_deadline: bigint;
  remainder_funded: boolean;
  contracted_quantity: number;
  grade_price_bps: number[];
  delivered_quantity: number;
  grade_index: number;
  settlement_bps: number;
  fx_resolved: boolean;
  fx_adjusted_total: bigint;
  fx_shortfall_amount: bigint;
  fx_shortfall_funded: boolean;
  fx_shortfall_deadline: bigint;
  dispute_pre_status: string;
  dispute_deadline: bigint;
}

export class UnsupportedSchemaVersionError extends ConfigurationError {
  readonly schemaVersion: unknown;

  constructor(schemaVersion: unknown) {
    super(`Unsupported commitment schema_version: ${String(schemaVersion)}`);
    this.name = "UnsupportedSchemaVersionError";
    this.schemaVersion = schemaVersion;
  }
}

export type CommitmentDecoder = (raw: Record<string, unknown>) => Commitment;

function unwrapStatus(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw) && typeof raw[0] === "string") return raw[0];
  if (raw && typeof raw === "object") {
    const tag = (raw as { tag?: unknown }).tag;
    if (typeof tag === "string") return tag;
    const keys = Object.keys(raw);
    if (keys.length === 1 && keys[0] !== undefined) return keys[0];
  }
  return String(raw);
}

function decodeV1(raw: Record<string, unknown>): Commitment {
  const base = raw as unknown as Commitment;
  return {
    ...base,
    schema_version: typeof raw.schema_version === "number" ? raw.schema_version : 1,
    status: unwrapStatus(raw.status),
    dispute_pre_status: unwrapStatus(raw.dispute_pre_status),
  };
}

function decodeV2(raw: Record<string, unknown>): Commitment {
  const v1 = decodeV1(raw);
  return {
    ...v1,
    schema_version: 2,
  };
}

const COMMITMENT_DECODERS = new Map<number, CommitmentDecoder>([
  [1, decodeV1],
  [2, decodeV2],
]);

export function registerCommitmentDecoder(version: number, decoder: CommitmentDecoder): void {
  COMMITMENT_DECODERS.set(version, decoder);
}

export function getSupportedSchemaVersions(): number[] {
  return [...COMMITMENT_DECODERS.keys()].sort((a, b) => a - b);
}

/**
 * Decodes a raw contract `CommitmentView` into the normalised internal
 * `Commitment` model using the registry keyed by `schema_version`.
 * Unknown or invalid versions fail loudly with `UnsupportedSchemaVersionError`.
 */
export function decodeCommitmentView(raw: unknown): Commitment {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UnsupportedSchemaVersionError(raw);
  }

  const record = raw as Record<string, unknown>;
  const version = record.schema_version === undefined ? 1 : record.schema_version;

  if (typeof version !== "number" || !Number.isInteger(version)) {
    throw new UnsupportedSchemaVersionError(version);
  }

  const decoder = COMMITMENT_DECODERS.get(version);
  if (!decoder) {
    throw new UnsupportedSchemaVersionError(version);
  }

  return decoder(record);
}
