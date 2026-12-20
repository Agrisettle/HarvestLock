import "dotenv/config";
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { pool } from "../src/db/pool.js";
import { stageAllocationMembers, recordAllocationMembers } from "../src/db/allocationMembers.js";
import { deliverPendingMessages, recordNotificationEvents } from "../src/notifications.js";
import type { SmsProvider } from "../src/sms/provider.js";
import type { WhatsAppProvider } from "../src/whatsapp/provider.js";
import type { Commitment } from "../src/stellar/client.js";

/** Issue #548: channel preference per member, with SMS fallback when WhatsApp fails. */

function fakeContractId(): string {
  return `CTEST${randomUUID().replace(/-/g, "").toUpperCase().slice(0, 50)}`;
}

function commitment(status: string): Commitment {
  return { status, delivered_quantity: 1_000 } as unknown as Commitment;
}

class CapturingSmsProvider implements SmsProvider {
  readonly name = "capturing-sms";
  sent: { to: string; text: string }[] = [];
  async send(to: string, text: string) {
    this.sent.push({ to, text });
    return { messageId: `sms-${randomUUID()}` };
  }
}

class CapturingWhatsAppProvider implements WhatsAppProvider {
  readonly name = "capturing-whatsapp";
  sent: { to: string; template: string }[] = [];
  constructor(private readonly shouldFail = false) {}
  async send(to: string, template: string) {
    if (this.shouldFail) throw new Error("template not yet approved");
    this.sent.push({ to, template });
    return { messageId: `wa-${randomUUID()}` };
  }
}

async function setChannel(contractId: string, channel: "sms" | "whatsapp"): Promise<void> {
  await pool.query("UPDATE allocation_members SET channel = $2 WHERE contract_id = $1", [contractId, channel]);
}

async function messageStatus(contractId: string): Promise<{ status: string; provider: string | null }> {
  const { rows } = await pool.query<{ status: string; provider: string | null }>(
    `SELECT m.status, m.provider FROM sms_messages m JOIN sms_events e ON e.id = m.event_id WHERE e.contract_id = $1 LIMIT 1`,
    [contractId],
  );
  return rows[0]!;
}

describe("channel-aware delivery", () => {
  it("sends over WhatsApp, not SMS, for a member whose channel preference is 'whatsapp'", async () => {
    const contractId = fakeContractId();
    const [staged] = stageAllocationMembers([{ phoneNumber: "+2348012345678", shareBps: 10_000 }]);
    await recordAllocationMembers(contractId, [staged!]);
    await setChannel(contractId, "whatsapp");
    await recordNotificationEvents(contractId, "Locked", commitment("Advance1Released"), "en");

    const sms = new CapturingSmsProvider();
    const whatsApp = new CapturingWhatsAppProvider();
    await deliverPendingMessages(sms, { contractId, whatsAppProvider: whatsApp });

    expect(whatsApp.sent).toHaveLength(1);
    expect(sms.sent).toHaveLength(0);
    const row = await messageStatus(contractId);
    expect(row.status).toBe("sent");
    expect(row.provider).toBe("capturing-whatsapp");
  });

  it("falls back to SMS when the WhatsApp send fails", async () => {
    const contractId = fakeContractId();
    const [staged] = stageAllocationMembers([{ phoneNumber: "+2348012345678", shareBps: 10_000 }]);
    await recordAllocationMembers(contractId, [staged!]);
    await setChannel(contractId, "whatsapp");
    await recordNotificationEvents(contractId, "Locked", commitment("Advance1Released"), "en");

    const sms = new CapturingSmsProvider();
    const whatsApp = new CapturingWhatsAppProvider(true);
    const result = await deliverPendingMessages(sms, { contractId, whatsAppProvider: whatsApp });

    expect(whatsApp.sent).toHaveLength(0);
    expect(sms.sent).toHaveLength(1);
    expect(result.sent).toBe(1);
    const row = await messageStatus(contractId);
    expect(row.status).toBe("sent");
    expect(row.provider).toBe("capturing-sms");
  });

  it("uses SMS directly for the default 'sms' channel, even when a WhatsApp provider is configured", async () => {
    const contractId = fakeContractId();
    const [staged] = stageAllocationMembers([{ phoneNumber: "+2348012345678", shareBps: 10_000 }]);
    await recordAllocationMembers(contractId, [staged!]);
    await recordNotificationEvents(contractId, "Locked", commitment("Advance1Released"), "en");

    const sms = new CapturingSmsProvider();
    const whatsApp = new CapturingWhatsAppProvider();
    await deliverPendingMessages(sms, { contractId, whatsAppProvider: whatsApp });

    expect(sms.sent).toHaveLength(1);
    expect(whatsApp.sent).toHaveLength(0);
  });
});
