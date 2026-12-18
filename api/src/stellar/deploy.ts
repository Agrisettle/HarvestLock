import {
  Address,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  BASE_FEE,
  hash as stellarHash,
  rpc,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { server, networkPassphrase } from "./rpc.js";
import { buildInvokeTransaction } from "./tx.js";
import { withRetry } from "./retry.js";
import { ConfigurationError, ServiceUnavailableError } from "../errors.js";

/**
 * One contract instance per commitment (PRD §4.8) — there is no factory
 * contract, so "creating a commitment" means deploying a fresh instance
 * of the escrow WASM. Deploying is a network operation, not a contract
 * call, so it needs a source account to pay the fee but no party's
 * require_auth — that only kicks in once `initialize` is called (buyer-
 * signed, via the generic tx.ts build/submit path, not this module).
 */

function deployerKeypair(): Keypair {
  const secret = process.env.DEPLOYER_SECRET_KEY;
  if (!secret) {
    throw new ConfigurationError("DEPLOYER_SECRET_KEY is not set — needed to pay contract-deploy fees");
  }
  return Keypair.fromSecret(secret);
}

function wasmHashBytes(): Buffer {
  const hex = process.env.ESCROW_WASM_HASH;
  if (!hex) {
    throw new ConfigurationError("ESCROW_WASM_HASH is not set — see .env.example for how to get it");
  }
  return Buffer.from(hex, "hex");
}

const STROOPS_PER_XLM = 10_000_000n;

function envXlmStroops(name: string, fallbackXlm: bigint): bigint {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallbackXlm * STROOPS_PER_XLM;
  if (!/^\d+$/.test(raw.trim())) {
    throw new ConfigurationError(`${name} must be a whole number of XLM`);
  }
  return BigInt(raw.trim()) * STROOPS_PER_XLM;
}

/** Native (XLM) balance of an account in stroops (an account ledger-entry read). */
async function nativeBalanceStroops(publicKey: string): Promise<bigint> {
  const entry = await withRetry(() => server.getAccountEntry(publicKey));
  return BigInt(entry.balance);
}

/**
 * Refuses (503) when the deployer's XLM balance is below
 * DEPLOYER_MIN_BALANCE_XLM (default 10), and warns once it is within
 * DEPLOYER_BALANCE_WARN_XLM (default 25). The same key is the source
 * account for every read simulation, so draining it takes down chain
 * reads as well as deploys.
 */
export async function assertDeployerBalance(log?: { warn: (obj: object, msg: string) => void }): Promise<void> {
  const floor = envXlmStroops("DEPLOYER_MIN_BALANCE_XLM", 10n);
  const warnAt = envXlmStroops("DEPLOYER_BALANCE_WARN_XLM", 25n);
  const balance = await nativeBalanceStroops(deployerKeypair().publicKey());
  if (balance < floor) {
    log?.warn({ balanceStroops: balance.toString(), floorStroops: floor.toString() }, "deployer balance below floor; refusing deploy");
    throw new ServiceUnavailableError("contract deployment is temporarily unavailable");
  }
  if (balance < warnAt) {
    log?.warn({ balanceStroops: balance.toString(), floorStroops: floor.toString() }, "deployer balance is near its floor; top it up");
  }
}

/** Deploys a new, uninitialized escrow contract instance. Returns its contract ID (C...). */
export async function deployContractInstance(): Promise<string> {
  const deployer = deployerKeypair();
  // Retried -- see client.ts's simulateRead / tx.ts's buildInvokeTransaction
  // for why (the exact "Account not found" flakiness this project has
  // already observed and documented, api/HANDOFF.md's "Known testnet
  // flakiness"). This was the one getAccount call in src/stellar/ that
  // hadn't been wrapped yet -- found the hard way, when it was the one
  // still failing during this session's live-testnet reputation tests.
  const account = await withRetry(() => server.getAccount(deployer.publicKey()));
  const salt = randomBytes(32);

  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(
      Operation.createCustomContract({
        address: new Address(deployer.publicKey()),
        wasmHash: wasmHashBytes(),
        salt,
      }),
    )
    .setTimeout(60)
    .build();

  const sim = await withRetry(() => server.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`simulation failed for contract deploy: ${sim.error}`);
  }

  const assembled = rpc.assembleTransaction(tx, sim).build();
  assembled.sign(deployer);

  const sendResult = await server.sendTransaction(assembled);
  if (sendResult.status === "ERROR") {
    throw new Error(`deploy rejected at submission: ${JSON.stringify(sendResult.errorResult)}`);
  }

  const hash = sendResult.hash;
  const started = Date.now();
  let result: rpc.Api.GetTransactionResponse | undefined;
  // Same eventually-consistent poll as tx.ts's submitSignedTransaction,
  // including tolerating a transient mid-poll throw instead of aborting
  // the whole wait over one blip -- this loop used to be a separate,
  // less-hardened copy of that one; kept in sync now.
  for (;;) {
    try {
      result = await server.getTransaction(hash);
      if (result.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) break;
    } catch {
      // fall through to the timeout check / sleep below and retry
    }
    if (Date.now() - started > 30_000) {
      throw new Error(`timed out waiting for deploy transaction ${hash} to be included`);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }

  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`deploy transaction ${hash} failed: ${JSON.stringify(result)}`);
  }

  if (!("returnValue" in result) || !result.returnValue) {
    throw new Error(`deploy transaction ${hash} succeeded but returned no contract address`);
  }
  return Address.fromScVal(result.returnValue).toString();
}

export interface InitializeOracleConfig {
  oracleContract: string;
  priceAsset: string;
  maxAgeSecs: bigint;
  /** The deal's true value in `priceAsset`, 7-decimal "stroop" units -- see lib.rs's OracleConfig.denominated_amount doc comment (PRD §4.2 option (b)). */
  denominatedAmount: bigint;
}

export interface InitializeArgs {
  buyer: string;
  cooperative: string;
  warehouseOperator: string;
  token: string;
  totalAmount: bigint;
  advance1Bps: number;
  advance2Bps: number;
  claimWindowSecs: bigint;
  remainderWindowSecs: bigint;
  deliveryWindowSecs: bigint;
  contractedQuantity: number;
  /** Pre-agreed grade -> price-multiplier table, in bps (10_000 = full price). See lib.rs's Commitment.grade_price_bps doc comment. */
  gradePriceBps: number[];
  /** `null`/`undefined` for a plain deal that needs no conversion -- see lib.rs's OracleConfig doc comment (PRD §16.3). */
  oracleConfig?: InitializeOracleConfig | null;
}

/**
 * `initialize`'s 13th argument is `Option<OracleConfig>`. `Option<T>`
 * encodes as `ScVal::Void` for `None` and `T`'s own encoding for `Some` --
 * no extra wrapper. Built manually rather than trusting `nativeToScVal`'s
 * object->map inference, same reason `allocationMemberToScVal` is --
 * **and** the map keys must be in ascending Symbol order (`denominated_amount`
 * < `max_age_secs` < `oracle_contract` < `price_asset`), not struct-declaration
 * order -- Soroban's host rejects an `ScVal::Map` with out-of-order keys as
 * malformed, it doesn't just look fields up by name regardless of position.
 * `OracleConfig` gained `denominated_amount` (PRD §4.2 option (b)'s FX
 * shortfall wiring) after this was first verified against Deployment 8;
 * re-verified with all four keys against the Deployment 9 instance before
 * wiring this into the route.
 */
function oracleConfigToScVal(config: InitializeOracleConfig | null | undefined): xdr.ScVal {
  if (!config) return xdr.ScVal.scvVoid();
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("denominated_amount"),
      val: nativeToScVal(config.denominatedAmount, { type: "i128" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("max_age_secs"),
      val: nativeToScVal(config.maxAgeSecs, { type: "u64" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("oracle_contract"),
      val: new Address(config.oracleContract).toScVal(),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("price_asset"),
      val: nativeToScVal(config.priceAsset, { type: "symbol" }),
    }),
  ]);
}

/** Builds the `initialize` args in the exact order lib.rs declares them. */
export function initializeArgs(a: InitializeArgs): xdr.ScVal[] {
  return [
    new Address(a.buyer).toScVal(),
    new Address(a.cooperative).toScVal(),
    new Address(a.warehouseOperator).toScVal(),
    new Address(a.token).toScVal(),
    nativeToScVal(a.totalAmount, { type: "i128" }),
    nativeToScVal(a.advance1Bps, { type: "u32" }),
    nativeToScVal(a.advance2Bps, { type: "u32" }),
    nativeToScVal(a.claimWindowSecs, { type: "u64" }),
    nativeToScVal(a.remainderWindowSecs, { type: "u64" }),
    nativeToScVal(a.deliveryWindowSecs, { type: "u64" }),
    nativeToScVal(a.contractedQuantity, { type: "u32" }),
    xdr.ScVal.scvVec(a.gradePriceBps.map((bps) => nativeToScVal(bps, { type: "u32" }))),
    oracleConfigToScVal(a.oracleConfig),
  ];
}

export interface CommitmentMetaArgs {
  crop: string;
  region: string;
  season: number;
  /** 32-byte agreement hash (64-char hex string or 32-byte Buffer). */
  agreementHash: string | Buffer;
}

export interface PriceIndexConfigArgs {
  oracleContract: string;
  priceAsset: string;
  maxAgeSecs: bigint;
  participationBps: number;
  bandBps: number;
}

export interface DeployAndInitializeArgs extends InitializeArgs {
  floorPricePerUnit?: bigint;
  callerBountyBps?: number;
  draftExpirySecs?: bigint;
  meta: CommitmentMetaArgs;
  priceIndexConfig?: PriceIndexConfigArgs | null;
  /** Optional 32-byte salt; generated randomly when omitted. */
  salt?: Buffer;
  /** Optional escrow WASM hash override; defaults to `ESCROW_WASM_HASH`. */
  wasmHash?: Buffer;
}

export function factoryContractId(): string | undefined {
  const id = process.env.FACTORY_CONTRACT_ID?.trim();
  if (!id) return undefined;
  if (!StrKey.isValidContract(id)) {
    throw new ConfigurationError("FACTORY_CONTRACT_ID must be a valid C... contract address");
  }
  return id;
}

/**
 * Computes the deterministic contract ID (C...) that Soroban's
 * `env.deployer().with_current_contract(salt).deploy_contract(...)`
 * produces when invoked on `factoryId`.
 */
export function predictFactoryContractId(
  factoryId: string,
  salt: Buffer,
  passphrase: string = networkPassphrase,
): string {
  const networkId = stellarHash(Buffer.from(passphrase));
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId,
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: new Address(factoryId).toScAddress(),
          salt,
        }),
      ),
    }),
  );
  return StrKey.encodeContract(stellarHash(preimage.toXDR()));
}

function commitmentTermsToScVal(a: DeployAndInitializeArgs): xdr.ScVal {
  // Keys must be in ascending Symbol order for Soroban's ScVal::Map host check.
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("advance1_bps"),
      val: nativeToScVal(a.advance1Bps, { type: "u32" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("advance2_bps"),
      val: nativeToScVal(a.advance2Bps, { type: "u32" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("caller_bounty_bps"),
      val: nativeToScVal(a.callerBountyBps ?? 0, { type: "u32" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("claim_window_secs"),
      val: nativeToScVal(a.claimWindowSecs, { type: "u64" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("contracted_quantity"),
      val: nativeToScVal(a.contractedQuantity, { type: "u32" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("delivery_window_secs"),
      val: nativeToScVal(a.deliveryWindowSecs, { type: "u64" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("draft_expiry_secs"),
      val: nativeToScVal(a.draftExpirySecs ?? 0n, { type: "u64" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("floor_price_per_unit"),
      val: nativeToScVal(a.floorPricePerUnit ?? 0n, { type: "i128" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("grade_price_bps"),
      val: xdr.ScVal.scvVec(a.gradePriceBps.map((bps) => nativeToScVal(bps, { type: "u32" }))),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("remainder_window_secs"),
      val: nativeToScVal(a.remainderWindowSecs, { type: "u64" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("total_amount"),
      val: nativeToScVal(a.totalAmount, { type: "i128" }),
    }),
  ]);
}

function commitmentMetaToScVal(meta: CommitmentMetaArgs): xdr.ScVal {
  const hashBytes =
    typeof meta.agreementHash === "string"
      ? Buffer.from(meta.agreementHash, "hex")
      : meta.agreementHash;
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("agreement_hash"),
      val: xdr.ScVal.scvBytes(hashBytes),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("crop"),
      val: nativeToScVal(meta.crop, { type: "symbol" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("region"),
      val: nativeToScVal(meta.region, { type: "symbol" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("season"),
      val: nativeToScVal(meta.season, { type: "u32" }),
    }),
  ]);
}

function priceIndexConfigToScVal(config: PriceIndexConfigArgs | null | undefined): xdr.ScVal {
  if (!config) return xdr.ScVal.scvVoid();
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("band_bps"),
      val: nativeToScVal(config.bandBps, { type: "u32" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("max_age_secs"),
      val: nativeToScVal(config.maxAgeSecs, { type: "u64" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("oracle_contract"),
      val: new Address(config.oracleContract).toScVal(),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("participation_bps"),
      val: nativeToScVal(config.participationBps, { type: "u32" }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol("price_asset"),
      val: nativeToScVal(config.priceAsset, { type: "symbol" }),
    }),
  ]);
}

/** Builds the `deploy_and_initialize` args in the exact order factory/src/lib.rs declares them. */
export function deployAndInitializeArgs(
  a: DeployAndInitializeArgs,
  salt: Buffer,
  wasmHash: Buffer,
): xdr.ScVal[] {
  return [
    xdr.ScVal.scvBytes(wasmHash),
    xdr.ScVal.scvBytes(salt),
    new Address(a.buyer).toScVal(),
    new Address(a.cooperative).toScVal(),
    new Address(a.warehouseOperator).toScVal(),
    new Address(a.token).toScVal(),
    commitmentTermsToScVal(a),
    commitmentMetaToScVal(a.meta),
    oracleConfigToScVal(a.oracleConfig),
    priceIndexConfigToScVal(a.priceIndexConfig),
  ];
}

/**
 * Builds an unsigned transaction invoking `deploy_and_initialize` on the
 * configured `FACTORY_CONTRACT_ID` and returns the XDR along with the
 * deterministically predicted escrow contract ID.
 */
export async function buildDeployAndInitializeTransaction(
  sourcePublicKey: string,
  args: DeployAndInitializeArgs,
): Promise<{ xdr: string; contractId: string; salt: string }> {
  const factoryId = factoryContractId();
  if (!factoryId) {
    throw new ConfigurationError("FACTORY_CONTRACT_ID is not set — required for factory deployment");
  }
  const salt = args.salt ?? randomBytes(32);
  const wasmHash = args.wasmHash ?? wasmHashBytes();
  const contractId = predictFactoryContractId(factoryId, salt);
  const txXdr = await buildInvokeTransaction({
    contractId: factoryId,
    method: "deploy_and_initialize",
    sourcePublicKey,
    args: deployAndInitializeArgs(args, salt, wasmHash),
  });
  return { xdr: txXdr, contractId, salt: salt.toString("hex") };
}
