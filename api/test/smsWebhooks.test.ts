import "dotenv/config";
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool } from "../src/db/pool.js";
import { stageAllocationMembers, recordAllocationMembers } from "../src/db/allocationMembers.js";
import { deliverPendingMessages, recordNotificationEvents } from "../src/notifications.js";
import { mapTermiiDlrStatus, type SmsProvider } from "../src/sms/provider.js";
import { applySmsDeliveryReceipt, verifySmsWebhookToken } from "../src/sms/webhooks.js";
import type { Commitment } from "../src/stellar/client.js";

/** Issue #546: Termii delivery receipts moving a sent message to 'delivered'/'dlr_failed'. */

function fakeContractId(): string {
  return `CTEST${randomUUID().replace(/-/g, "").toUpperCase().slice(0, 50)}`;
}

class CapturingProvider implements SmsProvider {
  readonly name = "capturing";
  sent: { to: string; text: string }[] = [];
  async send(to: string, text: string): Promise<{ messageId: string | null }> {
    this.sent.push({ to, text });
    return { messageId: `dlr-test-${this.sent.length}-${randomUUID()}` };
  }
}

function commitment(status: string): Commitment {
  return { status, delivered_quantity: 1_000 } as unknown as Commitment;
}

async function messageByContract(contractId: string): Promise<{ status: string; provider_message_id: string | null; delivered_at: Date | null }> {
  const { rows } = await pool.query<{ status: string; provider_message_id: string | null; delivered_at: Date | null }>(
    `SELECT m.status, m.provider_message_id, m.delivered_at FROM sms_messages m
     JOIN sms_events e ON e.id = m.event_id WHERE e.contract_id = $1 LIMIT 1`,
    [contractId],
  );
  return rows[0]!;
}

describe("sms/provider mapTermiiDlrStatus", () => {
  it("maps Termii's terminal statuses and ignores non-terminal ones", () => {
    expect(mapTermiiDlrStatus("DELIVERED")).toBe("delivered");
    expect(mapTermiiDlrStatus("delivered")).toBe("delivered");
    expect(mapTermiiDlrStatus("EXPIRED")).toBe("dlr_failed");
    expect(mapTermiiDlrStatus("REJECTED")).toBe("dlr_failed");
    expect(mapTermiiDlrStatus("SENT")).toBeNull();
    expect(mapTermiiDlrStatus(undefined)).toBeNull();
  });
});

describe("sms/webhooks verifySmsWebhookToken", () => {
  it("accepts only an exact match and rejects a missing token", () => {
    expect(verifySmsWebhookToken("s3cret", "s3cret")).toBe(true);
    expect(verifySmsWebhookToken("s3cret", "wrong")).toBe(false);
    expect(verifySmsWebhookToken("s3cret", undefined)).toBe(false);
  });
});

describe("applySmsDeliveryReceipt", () => {
  async function seedSentMessage(): Promise<{ contractId: string; messageId: string }> {
    const contractId = fakeContractId();
    const [staged] = stageAllocationMembers([{ phoneNumber: "+2348012345678", shareBps: 10_000 }]);
    await recordAllocationMembers(contractId, [staged!]);
    await recordNotificationEvents(contractId, "Locked", commitment("Advance1Released"), "en");
    const provider = new CapturingProvider();
    await deliverPendingMessages(provider, { contractId });
    const row = await messageByContract(contractId);
    expect(row.status).toBe("sent");
    return { contractId, messageId: row.provider_message_id! };
  }

  it("moves a sent message to delivered on a DELIVERED receipt", async () => {
    const { contractId, messageId } = await seedSentMessage();
    const outcome = await applySmsDeliveryReceipt("termii", { message_id: messageId, status: "DELIVERED" });
    expect(outcome).toEqual({ ok: true, matched: true, status: "delivered" });
    const row = await messageByContract(contractId);
    expect(row.status).toBe("delivered");
    expect(row.delivered_at).not.toBeNull();
  });

  it("moves a sent message to dlr_failed on a REJECTED receipt, without setting delivered_at", async () => {
    const { contractId, messageId } = await seedSentMessage();
    await applySmsDeliveryReceipt("termii", { message_id: messageId, status: "REJECTED" });
    const row = await messageByContract(contractId);
    expect(row.status).toBe("dlr_failed");
    expect(row.delivered_at).toBeNull();
  });

  it("is idempotent: the same receipt applied twice only counts once", async () => {
    const { messageId } = await seedSentMessage();
    const first = await applySmsDeliveryReceipt("termii", { message_id: messageId, status: "DELIVERED" });
    const second = await applySmsDeliveryReceipt("termii", { message_id: messageId, status: "DELIVERED" });
    expect(first.duplicate).toBeFalsy();
    expect(second.duplicate).toBe(true);
  });

  it("ignores a non-terminal status without touching the message", async () => {
    const { contractId } = await seedSentMessage();
    const outcome = await applySmsDeliveryReceipt("termii", { message_id: "whatever", status: "SENT" });
    expect(outcome).toEqual({ ok: true, matched: false });
    const row = await messageByContract(contractId);
    expect(row.status).toBe("sent");
  });

  it("rejects a receipt with no message_id", async () => {
    await expect(applySmsDeliveryReceipt("termii", { status: "DELIVERED" })).rejects.toThrow();
  });

  it("is a no-op for an unknown message_id (never created a dangling row)", async () => {
    const outcome = await applySmsDeliveryReceipt("termii", { message_id: `unknown-${randomUUID()}`, status: "DELIVERED" });
    expect(outcome.matched).toBe(false);
  });
});
