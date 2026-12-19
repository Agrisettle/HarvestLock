import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { pool } from "../src/db/pool.js";
import {
  checkVerifiedBuyersKybStatus,
  getBuyerKybNotifications,
  getBuyerVerification,
  handleSep12Webhook,
  recordKybStatusChange,
  type KybConfig,
  type KybDeps,
} from "../src/kyb.js";

const TEST_CONFIG: KybConfig = {
  enforcement: "enforce",
  trustedAnchors: ["anchor.example.org"],
  validityDays: 182,
  customerType: null,
  networkPassphrase: "Test SDF Network ; September 2015",
};

describe("ongoing buyer KYB via SEP-12 (#617)", () => {
  beforeEach(async () => {
    await pool.query("TRUNCATE buyer_verifications, kyb_notifications CASCADE");
  });

  afterAll(async () => {
    await pool.end();
  });

  it("lapses verification and notifies buyer when anchor webhook reports status change", async () => {
    const buyer = Keypair.random().publicKey();

    await recordKybStatusChange(TEST_CONFIG, {
      account: buyer,
      anchorDomain: "anchor.example.org",
      status: "ACCEPTED",
      customerId: "cust-123",
    });

    const before = await getBuyerVerification(TEST_CONFIG, buyer);
    expect(before.verified).toBe(true);

    const webhookResult = await handleSep12Webhook(TEST_CONFIG, "anchor.example.org", {
      id: "cust-123",
      account: buyer,
      status: "NEEDS_INFO",
      message: "Business registration expired",
    });

    expect(webhookResult.lapsed).toBe(true);
    expect(webhookResult.notification).not.toBeNull();
    expect(webhookResult.notification?.new_status).toBe("NEEDS_INFO");

    const after = await getBuyerVerification(TEST_CONFIG, buyer);
    expect(after.verified).toBe(false);
    expect(after.current).toBeNull();
    expect(after.latest?.sep12_status).toBe("NEEDS_INFO");

    const notifications = await getBuyerKybNotifications(buyer);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.previous_status).toBe("ACCEPTED");
    expect(notifications[0]!.new_status).toBe("NEEDS_INFO");
    expect(notifications[0]!.reason).toBe("Business registration expired");
  });

  it("periodic SEP-12 check lapses verification against mock anchor when status becomes REJECTED", async () => {
    const buyer = Keypair.random().publicKey();
    const anchorSigningKey = Keypair.random().publicKey();

    await recordKybStatusChange(TEST_CONFIG, {
      account: buyer,
      anchorDomain: "anchor.example.org",
      status: "ACCEPTED",
      customerId: "cust-456",
    });

    const mockDeps: KybDeps = {
      resolveToml: async () => ({
        NETWORK_PASSPHRASE: TEST_CONFIG.networkPassphrase,
        WEB_AUTH_ENDPOINT: "https://anchor.example.org/auth",
        KYC_SERVER: "https://anchor.example.org/kyc",
        SIGNING_KEY: anchorSigningKey,
      }),
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: "cust-456",
            status: "REJECTED",
            message: "Sanctions match",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    };

    const summary = await checkVerifiedBuyersKybStatus(TEST_CONFIG, mockDeps);
    expect(summary.checked).toBe(1);
    expect(summary.lapsed).toBe(1);
    expect(summary.errors).toEqual([]);

    const after = await getBuyerVerification(TEST_CONFIG, buyer);
    expect(after.verified).toBe(false);
    expect(after.latest?.sep12_status).toBe("REJECTED");

    const notifications = await getBuyerKybNotifications(buyer);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.new_status).toBe("REJECTED");
  });
});
