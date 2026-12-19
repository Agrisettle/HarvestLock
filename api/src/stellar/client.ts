import {
  Contract,
  TransactionBuilder,
  BASE_FEE,
  Keypair,
  scValToNative,
  rpc,
  Account,
  Address,
  xdr,
} from "@stellar/stellar-sdk";
import { server, networkPassphrase } from "./rpc.js";
import { withRetry } from "./retry.js";
import { ConfigurationError, contractErrorFromSimulation } from "../errors.js";

/**
 * Every read in this module works by *simulating* a contract invocation —
 * never submitting a transaction — which is how Soroban read-only calls
 * work: simulation still needs a source account for fee/sequence-number
 * context, but nothing is signed or sent to the network, so any funded
 * account works as the "reader," including one with no relationship to
 * the commitment being read.
 */

function readerPublicKey(): string {
  const secret = process.env.DEPLOYER_SECRET_KEY;
  if (!secret) {
    throw new ConfigurationError("DEPLOYER_SECRET_KEY is not set — needed as the simulation source account");
  }
  return Keypair.fromSecret(secret).publicKey();
}

/**
 * Short in-memory cache for read simulations (#407). Configurable via
 * READ_CACHE_TTL_MS; 0 disables caching. Single-flight coalesces concurrent
 * reads of the same (contract, method) onto one in-flight promise.
 */
const READ_CACHE_TTL_MS = Number(process.env.READ_CACHE_TTL_MS ?? 5_000);
const readCache = new Map<string, { value: unknown; expiresAt: number }>();
const inFlight = new Map<string, Promise<unknown>>();

/** Drop every cached/in-flight read. Called after a confirmed write so the
 * post-submit refresh can't serve a pre-write snapshot from the 5 s cache;
 * also useful as a test hook. */
export function clearReadCache(): void {
  readCache.clear();
  inFlight.clear();
}

async function simulateRead(contractId: string, method: string, args: xdr.ScVal[] = []): Promise<unknown> {
  // Args are part of the cache key: available_actions(party) differs per party.
  const key = `${contractId}:${method}:${args.map((a) => a.toXDR("base64")).join(",")}`;
  const now = Date.now();
  const cached = readCache.get(key);
  if (READ_CACHE_TTL_MS > 0 && cached && cached.expiresAt > now) {
    return cached.value;
  }

  const existing = inFlight.get(key);
  if (existing) return existing;

  const promise = (async () => {
    // Simulation never checks sequence numbers, so a fixed Account with
    // sequence "0" is sufficient — no server.getAccount() round trip.
    const account = new Account(readerPublicKey(), "0");
    const contract = new Contract(contractId);

    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await withRetry(() => server.simulateTransaction(tx));

    if (rpc.Api.isSimulationError(sim)) {
      throw (
        contractErrorFromSimulation(method, sim.error, {
          notFoundOnMissingInstance: true,
          contractId,
        }) ?? new Error(`contract simulation failed for ${method}: ${sim.error}`)
      );
    }
    if (!rpc.Api.isSimulationSuccess(sim)) {
      throw new Error(`contract simulation did not succeed for ${method}`);
    }
    if (!sim.result) {
      throw new Error(`contract simulation for ${method} returned no result`);
    }

    return scValToNative(sim.result.retval);
  })();

  inFlight.set(key, promise);
  try {
    const value = await promise;
    if (READ_CACHE_TTL_MS > 0) {
      readCache.set(key, { value, expiresAt: Date.now() + READ_CACHE_TTL_MS });
    }
    return value;
  } finally {
    inFlight.delete(key);
  }
}

export interface Commitment {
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
  // The status to restore once a dispute resolves — "Draft" (an
  // otherwise-impossible value here, see lib.rs's doc comment) whenever
  // `status` isn't "Disputed".
  dispute_pre_status: string;
  dispute_deadline: bigint;
}

/**
 * `Status` has no payload on any variant, so scValToNative resolves it to a
 * one-element array (e.g. `['Draft']`), not a bare string — verified
 * empirically against the live deployed contract, not assumed. Every read
 * that surfaces a Status goes through this to hand callers the plain name.
 */
function unwrapStatus(value: unknown): string {
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string") {
    return value[0];
  }
  throw new Error(`expected a Status enum value, got: ${JSON.stringify(value)}`);
}

/** Mirrors the contract's `get_status` — returns the bare Status variant name. */
export async function getStatus(contractId: string): Promise<string> {
  const result = await simulateRead(contractId, "get_status");
  return unwrapStatus(result);
}

/**
 * Calls the contract's `available_actions(party)` read, if the deployed
 * contract has it. NOTE: the contract lives in a separate repo
 * (HarvestLock-Contracts) and this repo carries no record of that method or
 * of its return shape, so callers must treat any failure (missing function,
 * unexpected shape) as "not supported" and fall back; see
 * ../availableActions.ts. The raw value is returned unparsed.
 */
export async function getAvailableActionsRaw(contractId: string, party: string): Promise<unknown> {
  return simulateRead(contractId, "available_actions", [new Address(party).toScVal()]);
}

/** Mirrors the contract's `get_commitment` — the full struct. */
export async function getCommitment(contractId: string): Promise<Commitment> {
  const result = (await simulateRead(contractId, "get_commitment")) as Commitment;
  return {
    ...result,
    status: unwrapStatus(result.status),
    dispute_pre_status: unwrapStatus(result.dispute_pre_status),
  };
}

export interface OracleConfig {
  oracle_contract: string;
  price_asset: string;
  max_age_secs: bigint;
  denominated_amount: bigint;
}

/**
 * Mirrors the contract's `get_oracle_config`. `null` if `initialize` never
 * set one -- unlike `getAllocation`'s `AllocationNotSet`, this is a valid
 * successful return (`Ok(None)`), not a contract error, so no "let it
 * propagate" throw here.
 */
export async function getOracleConfig(contractId: string): Promise<OracleConfig | null> {
  return (await simulateRead(contractId, "get_oracle_config")) as OracleConfig | null;
}

export interface OracleRate {
  price: bigint;
  timestamp: bigint;
}

/**
 * Mirrors the contract's `oracle_rate` -- throws (`OracleNotConfigured`,
 * `OraclePriceUnavailable`, or `OracleStale`) if the read can't succeed
 * right now, same "let the contract error propagate" convention as
 * `getStatus`/`getAllocation`.
 */
export async function getOracleRate(contractId: string): Promise<OracleRate> {
  return (await simulateRead(contractId, "oracle_rate")) as OracleRate;
}

export interface AllocationMember {
  // scValToNative decodes BytesN as a Uint8Array, not a Node Buffer --
  // callers that need hex must go through Buffer.from(member_hash), not
  // member_hash.toString("hex") (which silently produces a comma-joined
  // decimal list on a plain Uint8Array instead of throwing).
  member_hash: Uint8Array;
  share_bps: number;
}

/**
 * Mirrors the contract's `get_allocation`. Throws (AllocationNotSet,
 * contract error #23) if `set_allocation` has never been called for this
 * commitment — same "let the contract error propagate" convention as
 * `getStatus` on an uninitialized contract.
 */
export async function getAllocation(contractId: string): Promise<AllocationMember[]> {
  return (await simulateRead(contractId, "get_allocation")) as AllocationMember[];
}
