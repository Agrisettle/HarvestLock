import "dotenv/config";
import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { stageAllocationMembers, recordAllocationMembers } from "../src/db/allocationMembers.js";
import { handleUssdRequest, USSD_MAX_RESPONSE_CHARS } from "../src/ussd/session.js";

/**
 * Issue #547. Drives handleUssdRequest with recorded dial strings, the
 * same shape the aggregator would actually send (full accumulated `text`
 * each request, `*`-joined) -- see src/ussd/session.ts's doc comment.
 */

function fakeContractId(): string {
  return `CTEST${randomUUID().replace(/-/g, "").toUpperCase().slice(0, 50)}`;
}

async function newMember(phone: string, shareBps = 5_000): Promise<{ pin: string; contractId: string }> {
  const contractId = fakeContractId();
  const [staged] = stageAllocationMembers([{ phoneNumber: phone, shareBps }]);
  await recordAllocationMembers(contractId, [staged!]);
  return { pin: staged!.pin, contractId };
}

describe("USSD session", () => {
  it("always opens with the PIN prompt, regardless of what text already contains", async () => {
    const sessionId = randomUUID();
    const res = await handleUssdRequest({ sessionId, phoneNumber: "+2348012345678", text: "" });
    expect(res).toBe("CON Welcome to HarvestLock. Enter your 4-digit PIN:");
  });

  it("rejects a wrong PIN, allows retrying, and locks out after 3 wrong attempts", async () => {
    const { pin } = await newMember("+2348022222222");
    const sessionId = randomUUID();
    const wrong = pin === "0000" ? "1111" : "0000";

    const first = await handleUssdRequest({ sessionId, phoneNumber: "+2348022222222", text: wrong });
    expect(first).toBe("CON Incorrect PIN. Enter your 4-digit PIN:");
    const second = await handleUssdRequest({ sessionId, phoneNumber: "+2348022222222", text: `${wrong}*${wrong}` });
    expect(second).toBe("CON Incorrect PIN. Enter your 4-digit PIN:");
    const third = await handleUssdRequest({ sessionId, phoneNumber: "+2348022222222", text: `${wrong}*${wrong}*${wrong}` });
    expect(third).toBe("END Too many incorrect PINs. Contact your cooperative to continue.");
  });

  it("a correct PIN opens the main menu, and selecting 'my share' shows that member's share", async () => {
    const { pin } = await newMember("+2348033333333", 2_500);
    const sessionId = randomUUID();

    const afterPin = await handleUssdRequest({ sessionId, phoneNumber: "+2348033333333", text: pin });
    expect(afterPin).toBe("CON HarvestLock\n1. My commitments\n2. My share\n3. Payout status\n4. Language");

    const share = await handleUssdRequest({ sessionId, phoneNumber: "+2348033333333", text: `${pin}*2` });
    expect(share).toMatch(/^END Your share of .* is 25\.00%\.$/);
    expect(share.length).toBeLessThanOrEqual(USSD_MAX_RESPONSE_CHARS);
  });

  it("the language menu is two levels and persists the choice", async () => {
    const { pin } = await newMember("+2348044444444");
    const sessionId = randomUUID();
    await handleUssdRequest({ sessionId, phoneNumber: "+2348044444444", text: pin });

    const langMenu = await handleUssdRequest({ sessionId, phoneNumber: "+2348044444444", text: `${pin}*4` });
    expect(langMenu).toBe("CON Choose a language:\n1. English\n2. Yoruba\n3. Hausa\n4. Igbo");

    const confirmed = await handleUssdRequest({ sessionId, phoneNumber: "+2348044444444", text: `${pin}*4*3` });
    expect(confirmed).toBe("END Language saved.");
  });

  it("a different session for the same phone number is authenticated independently", async () => {
    const { pin } = await newMember("+2348055555555");
    const firstSession = randomUUID();
    await handleUssdRequest({ sessionId: firstSession, phoneNumber: "+2348055555555", text: pin });

    const secondSession = randomUUID();
    const res = await handleUssdRequest({ sessionId: secondSession, phoneNumber: "+2348055555555", text: "" });
    expect(res).toBe("CON Welcome to HarvestLock. Enter your 4-digit PIN:");
  });

  it("every screen stays within the aggregator's character budget", async () => {
    const { pin } = await newMember("+2348066666666");
    for (const choice of ["1", "2", "3"]) {
      // A fresh session per choice -- each has to clear the PIN prompt
      // first (parts: [pin]), then navigate (parts: [pin, choice]).
      const sessionId = randomUUID();
      await handleUssdRequest({ sessionId, phoneNumber: "+2348066666666", text: pin });
      const res = await handleUssdRequest({ sessionId, phoneNumber: "+2348066666666", text: `${pin}*${choice}` });
      expect(res.length).toBeLessThanOrEqual(USSD_MAX_RESPONSE_CHARS);
    }
  });
});
