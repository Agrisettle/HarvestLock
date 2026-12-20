import { createHash } from "node:crypto";
import { getCommitment, getOracleConfig, type Commitment, type OracleConfig } from "../stellar/client.js";

/**
 * The terms of a commitment: everything `initialize()` fixed for good,
 * read live from the chain (never from a request body or a cache that
 * could drift), so the hash printed on an agreement always matches what
 * the contract itself holds. Deliberately excludes every field that
 * changes after initialize() (status, delivered_quantity, claimed
 * flags, ...) — those describe progress against the terms, not the
 * terms, and would make the hash a moving target.
 */
export interface CanonicalTerms {
  contractId: string;
  buyer: string;
  cooperative: string;
  warehouseOperator: string;
  token: string;
  totalAmount: string;
  advance1Bps: number;
  advance2Bps: number;
  claimWindowSecs: string;
  remainderWindowSecs: string;
  deliveryDeadline: string;
  contractedQuantity: number;
  gradePriceBps: number[];
  oracleConfig: {
    oracleContract: string;
    priceAsset: string;
    maxAgeSecs: string;
    denominatedAmount: string;
  } | null;
}

export function toCanonicalTerms(contractId: string, c: Commitment, oracle: OracleConfig | null): CanonicalTerms {
  return {
    contractId,
    buyer: c.buyer,
    cooperative: c.cooperative,
    warehouseOperator: c.warehouse_operator,
    token: c.token,
    totalAmount: c.total_amount.toString(),
    advance1Bps: c.advance1_bps,
    advance2Bps: c.advance2_bps,
    claimWindowSecs: c.claim_window_secs.toString(),
    remainderWindowSecs: c.remainder_window_secs.toString(),
    deliveryDeadline: c.delivery_deadline.toString(),
    contractedQuantity: c.contracted_quantity,
    gradePriceBps: c.grade_price_bps,
    oracleConfig: oracle
      ? {
          oracleContract: oracle.oracle_contract,
          priceAsset: oracle.price_asset,
          maxAgeSecs: oracle.max_age_secs.toString(),
          denominatedAmount: oracle.denominated_amount.toString(),
        }
      : null,
  };
}

/** Reads a commitment's terms straight from the chain (two read-only simulations). */
export async function fetchCanonicalTerms(contractId: string): Promise<CanonicalTerms> {
  const [commitment, oracle] = await Promise.all([getCommitment(contractId), getOracleConfig(contractId)]);
  return toCanonicalTerms(contractId, commitment, oracle);
}

/** Deterministic key order, independent of property insertion order or JS engine, so the same terms always hash the same. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

/** The canonical JSON document a terms hash is computed over — exposed so callers (and tests) can inspect exactly what was hashed. */
export function canonicalTermsJson(terms: CanonicalTerms): string {
  return stableStringify(terms);
}

/** sha256 hex digest of the canonical terms JSON — what gets printed on the PDF and stored in `agreement_hashes`. */
export function hashTerms(terms: CanonicalTerms): string {
  return createHash("sha256").update(canonicalTermsJson(terms)).digest("hex");
}
