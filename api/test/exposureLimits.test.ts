import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { pool } from "../src/db/pool.js";
import {
  createExposureLimit,
  checkExposure,
  recordExposureCommitment,
} from "../src/exposureLimits.js";

describe("buyer-defined concentration limits (#555)", () => {
  beforeEach(async () => {
    await pool.query("TRUNCATE exposure_limits, exposure_commitments");
  });

  afterAll(async () => {
    await pool.end();
  });

  it("warn mode reports a breach but does not block", async () => {
    const coop = Keypair.random().publicKey();
    await createExposureLimit({ scopeType: "cooperative", scopeValue: coop, limitAmount: "1000", mode: "warn" });

    await recordExposureCommitment({ cooperativeAddress: coop, amount: "600" });

    const breaches = await checkExposure({ cooperativeAddress: coop, amount: "500" });
    expect(breaches).toHaveLength(1);
    expect(breaches[0]).toMatchObject({
      scopeType: "cooperative",
      scopeValue: coop,
      mode: "warn",
      limitAmount: "1000",
      currentAmount: "600",
      projectedAmount: "1100",
    });
  });

  it("block mode breach is distinguishable from warn so callers can refuse submission", async () => {
    const region = "Kano";
    await createExposureLimit({ scopeType: "region", scopeValue: region, limitAmount: "1000", mode: "block" });

    await recordExposureCommitment({ cooperativeAddress: Keypair.random().publicKey(), region, amount: "900" });

    const breaches = await checkExposure({ cooperativeAddress: Keypair.random().publicKey(), region, amount: "200" });
    expect(breaches).toHaveLength(1);
    expect(breaches[0]!.mode).toBe("block");
  });

  it("checks every applicable dimension at once and only reports the ones that breach", async () => {
    const coop = Keypair.random().publicKey();
    const crop = "cocoa";
    await createExposureLimit({ scopeType: "cooperative", scopeValue: coop, limitAmount: "10000", mode: "warn" });
    await createExposureLimit({ scopeType: "crop", scopeValue: crop, limitAmount: "500", mode: "block" });

    const breaches = await checkExposure({ cooperativeAddress: coop, crop, amount: "600" });
    expect(breaches).toHaveLength(1);
    expect(breaches[0]!.scopeType).toBe("crop");
  });

  it("reports no breach when nothing exceeds its limit", async () => {
    const coop = Keypair.random().publicKey();
    await createExposureLimit({ scopeType: "cooperative", scopeValue: coop, limitAmount: "1000", mode: "block" });

    const breaches = await checkExposure({ cooperativeAddress: coop, amount: "999" });
    expect(breaches).toHaveLength(0);
  });

  it("an unconfigured scope never breaches", async () => {
    const breaches = await checkExposure({ cooperativeAddress: Keypair.random().publicKey(), amount: "999999999" });
    expect(breaches).toHaveLength(0);
  });
});
