import "dotenv/config";
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { stageAllocationMembers, recordAllocationMembers } from "../src/db/allocationMembers.js";
import { queueAllocationRecordedMessages, deliverPendingMessages } from "../src/notifications.js";
import { renderSms, SMS_LOCALES, SMS_EVENT_KEYS } from "../src/sms/templates.js";
import type { SmsProvider } from "../src/sms/provider.js";

/** Issue #551: one `allocation_recorded` SMS per member, with their own share, PIN and the USSD short code. */

function fakeContractId(): string {
  return `CTEST${randomUUID().replace(/-/g, "").toUpperCase().slice(0, 50)}`;
}

class CapturingProvider implements SmsProvider {
  readonly name = "capturing";
  sent: { to: string; text: string }[] = [];
  async send(to: string, text: string) {
    this.sent.push({ to, text });
    return { messageId: `alloc-${randomUUID()}` };
  }
}

describe("queueAllocationRecordedMessages", () => {
  it("queues one message per member, each with their own share and PIN", async () => {
    const contractId = fakeContractId();
    const staged = stageAllocationMembers([
      { phoneNumber: "+2348012345678", shareBps: 2_500 },
      { phoneNumber: "+2348098765432", shareBps: 7_500 },
    ]);
    const recorded = await recordAllocationMembers(contractId, staged);

    const queued = await queueAllocationRecordedMessages(contractId, recorded, "en", "*384*20#");
    expect(queued).toBe(2);

    const provider = new CapturingProvider();
    const result = await deliverPendingMessages(provider, { contractId });
    expect(result.sent).toBe(2);

    const texts = provider.sent.map((m) => m.text).sort();
    const expected = recorded
      .map((m) => renderSms("en", "allocation_recorded", { sharePercent: (m.shareBps / 100).toFixed(2), ussdCode: "*384*20#", pin: m.pin }))
      .sort();
    expect(texts).toEqual(expected);
  });

  it("is a no-op for an empty member list", async () => {
    const contractId = fakeContractId();
    expect(await queueAllocationRecordedMessages(contractId, [], "en", "*384*20#")).toBe(0);
  });

  it("every locale's allocation_recorded template renders under the 140-char budget", () => {
    for (const locale of SMS_LOCALES) {
      const rendered = renderSms(locale, "allocation_recorded", { sharePercent: "100.00", ussdCode: "*384*20#", pin: "1234" });
      expect(rendered.length).toBeLessThanOrEqual(140);
    }
  });

  it("allocation_recorded is a real event key alongside the original six", () => {
    expect(SMS_EVENT_KEYS).toContain("allocation_recorded");
    expect(SMS_EVENT_KEYS).toHaveLength(7);
  });
});
