import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Keypair, StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  deployAndInitializeArgs,
  factoryContractId,
  predictFactoryContractId,
  type DeployAndInitializeArgs,
} from "../src/stellar/deploy.js";
import { ConfigurationError } from "../src/errors.js";

const SAMPLE_FACTORY = StrKey.encodeContract(Buffer.alloc(32, 0x11));
const SAMPLE_TOKEN = StrKey.encodeContract(Buffer.alloc(32, 0x22));

function makeSampleArgs(): DeployAndInitializeArgs {
  return {
    buyer: Keypair.random().publicKey(),
    cooperative: Keypair.random().publicKey(),
    warehouseOperator: Keypair.random().publicKey(),
    token: SAMPLE_TOKEN,
    totalAmount: 100_000_000n,
    advance1Bps: 3000,
    advance2Bps: 4000,
    claimWindowSecs: 86400n,
    remainderWindowSecs: 86400n,
    deliveryWindowSecs: 604800n,
    contractedQuantity: 1000,
    gradePriceBps: [10000, 8000],
    meta: {
      crop: "maize",
      region: "rift",
      season: 2026,
      agreementHash: "ab".repeat(32),
    },
  };
}

describe("factory deployment helpers", () => {
  const prevFactory = process.env.FACTORY_CONTRACT_ID;

  beforeEach(() => {
    delete process.env.FACTORY_CONTRACT_ID;
  });

  afterEach(() => {
    if (prevFactory === undefined) {
      delete process.env.FACTORY_CONTRACT_ID;
    } else {
      process.env.FACTORY_CONTRACT_ID = prevFactory;
    }
  });

  it("factoryContractId returns undefined when unset, throws on invalid, returns valid C... id", () => {
    expect(factoryContractId()).toBeUndefined();
    process.env.FACTORY_CONTRACT_ID = "not-a-contract";
    expect(() => factoryContractId()).toThrow(ConfigurationError);
    process.env.FACTORY_CONTRACT_ID = SAMPLE_FACTORY;
    expect(factoryContractId()).toBe(SAMPLE_FACTORY);
  });

  it("predictFactoryContractId is deterministic for a given factory, salt, and passphrase", () => {
    const saltA = Buffer.alloc(32, 0x01);
    const saltB = Buffer.alloc(32, 0x02);
    const id1 = predictFactoryContractId(SAMPLE_FACTORY, saltA, "Test SDF Network ; September 2015");
    const id2 = predictFactoryContractId(SAMPLE_FACTORY, saltA, "Test SDF Network ; September 2015");
    const id3 = predictFactoryContractId(SAMPLE_FACTORY, saltB, "Test SDF Network ; September 2015");

    expect(StrKey.isValidContract(id1)).toBe(true);
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
  });

  it("deployAndInitializeArgs encodes 10 arguments with sorted map keys and Void for omitted configs", () => {
    const salt = Buffer.alloc(32, 0x03);
    const wasmHash = Buffer.alloc(32, 0x04);
    const args = deployAndInitializeArgs(makeSampleArgs(), salt, wasmHash);

    expect(args).toHaveLength(10);
    expect(Buffer.from(scValToNative(args[0]!) as Uint8Array)).toEqual(wasmHash);
    expect(Buffer.from(scValToNative(args[1]!) as Uint8Array)).toEqual(salt);

    const termsKeys = Object.keys(scValToNative(args[6]!) as Record<string, unknown>);
    expect(termsKeys).toEqual([...termsKeys].sort());

    const metaKeys = Object.keys(scValToNative(args[7]!) as Record<string, unknown>);
    expect(metaKeys).toEqual([...metaKeys].sort());

    expect(scValToNative(args[8]!)).toBeNull();
    expect(scValToNative(args[9]!)).toBeNull();
  });
});
