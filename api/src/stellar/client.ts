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
import { withSpan } from "../telemetry.js";
import { decodeCommitmentView, type Commitment } from "./commitmentDecoder.js";

export type { Commitment };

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

    const sim = await withSpan("stellar.simulate", { "stellar.contract": contractId, "stellar.method": method, "stellar.read": true }, () =>
      withRetry(() => server.simulateTransaction(tx)),
    );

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

/** Mirrors the contract's `get_commitment` — the full struct, decoded by schema_version. */
export async function getCommitment(contractId: string): Promise<Commitment> {
  const result = await simulateRead(contractId, "get_commitment");
  return decodeCommitmentView(result);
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

/**
 * Every address the contract names as an arbiter for this commitment: the
 * escalation arbiter (`get_escalation_config`, who may call `arbiter_rule`)
 * and the fee-funded arbiter (`get_arbiter_config`, #446), deduplicated.
 * Empty when neither is configured. A read that fails (an older contract
 * without the method, or an RPC error) counts as "no arbiter from that
 * source", so callers using this to grant access fail closed.
 */
export async function getArbiters(contractId: string): Promise<string[]> {
  const read = async (method: string) => {
    try {
      const cfg = (await simulateRead(contractId, method)) as { arbiter?: unknown } | null;
      return typeof cfg?.arbiter === "string" ? [cfg.arbiter] : [];
    } catch {
      return [];
    }
  };
  const found = [...(await read("get_escalation_config")), ...(await read("get_arbiter_config"))];
  return [...new Set(found)];
}

/** A unit-variant contract enum decodes as a one-element array (see unwrapStatus). */
function unwrapEnum(value: unknown): string | null {
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string") return value[0];
  return typeof value === "string" ? value : null;
}

/** Mirrors `get_escalation_config` (#444): who may call `arbiter_rule`, and after how long. */
export interface EscalationConfig {
  arbiter: string;
  negotiation_window_secs: bigint;
}

/** Mirrors `get_arbiter_config` (#446): the fee-funded arbiter who accepts, posts a bond and rules a split. */
export interface ArbiterConfig {
  arbiter: string;
  fee_amount: bigint;
  buyer_fee_bps: number;
  bond_amount: bigint;
  ruling_window_secs: bigint;
}

/** Mirrors `get_dispute_context`: the active dispute's reason and escalation window. */
export interface DisputeContext {
  reason: string;
  escalation_deadline: bigint;
  escalated: boolean;
}

/** Mirrors `get_arbitration_state` (#446). */
export interface ArbitrationState {
  phase: string;
  buyer_fee_funded: boolean;
  cooperative_fee_funded: boolean;
  bond_held: bigint;
  ruling_deadline: bigint;
}

/**
 * The four reads the arbiter console (issue #580) needs. Each is null when
 * the contract has no such config or state, or doesn't have the method:
 * older deployments predate the arbiter roles.
 */
export async function getArbitrationView(contractId: string): Promise<{
  escalation: EscalationConfig | null;
  arbiter: ArbiterConfig | null;
  context: DisputeContext | null;
  arbitration: ArbitrationState | null;
}> {
  const read = async <T>(method: string): Promise<T | null> => {
    try {
      return ((await simulateRead(contractId, method)) as T | null) ?? null;
    } catch {
      return null;
    }
  };
  const [escalation, arbiter, rawContext, rawState] = await Promise.all([
    read<EscalationConfig>("get_escalation_config"),
    read<ArbiterConfig>("get_arbiter_config"),
    read<Record<string, unknown>>("get_dispute_context"),
    read<Record<string, unknown>>("get_arbitration_state"),
  ]);
  const context = rawContext
    ? {
        reason: unwrapEnum(rawContext.reason) ?? "Other",
        escalation_deadline: BigInt((rawContext.escalation_deadline as bigint | number | undefined) ?? 0),
        escalated: Boolean(rawContext.escalated),
      }
    : null;
  const arbitration = rawState
    ? {
        phase: unwrapEnum(rawState.phase) ?? "None",
        buyer_fee_funded: Boolean(rawState.buyer_fee_funded),
        cooperative_fee_funded: Boolean(rawState.cooperative_fee_funded),
        bond_held: BigInt((rawState.bond_held as bigint | number | undefined) ?? 0),
        ruling_deadline: BigInt((rawState.ruling_deadline as bigint | number | undefined) ?? 0),
      }
    : null;
  return { escalation, arbiter, context, arbitration };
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

export interface ReceivableAssignment {
  lender: string;
  amount_cap: bigint;
  paid: bigint;
}

export interface ReceivableView {
  min: bigint;
  max: bigint | null;
  settled: bigint;
  assigned_to: string | null;
  at_risk_reasons: string[];
}

export async function getReceivable(contractId: string): Promise<ReceivableAssignment | null> {
  return (await simulateRead(contractId, "get_receivable")) as ReceivableAssignment | null;
}

export async function getReceivableView(contractId: string): Promise<ReceivableView> {
  return (await simulateRead(contractId, "get_receivable_view")) as ReceivableView;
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
