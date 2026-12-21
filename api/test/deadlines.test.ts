import "dotenv/config";
import { describe, it, expect } from "vitest";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { pool } from "../src/db/pool.js";
import type { Commitment } from "../src/stellar/client.js";
import {
  computeDeadlines,
  desiredReminders,
  dispatchDueReminders,
  recomputeSchedule,
  type DeadlineFields,
} from "../src/deadlines.js";
import { handleRecordedEvent } from "../src/events/hooks.js";
import { commitmentSnapshot, type CommitmentEvent } from "../src/events/store.js";

/**
 * Issue #544: deadline scheduler. Tests use the real Postgres outbox
 * and fake SMS/email providers; nothing leaves the machine.
 */

function randomContractId(): string {
  return StrKey.encodeContract(randomBytes(32));
}

const buyer = Keypair.random().publicKey();
const cooperative = Keypair.random().publicKey();
const warehouse = Keypair.random().publicKey();

function commitment(status: string, deadlineSecs: number): Commitment {
  return {
    buyer,
    cooperative,
    warehouse_operator: warehouse,
    token: buyer,
    total_amount: 1_000_000_000n,
    advance1_bps: 1500,
    advance2_bps: 2000,
    claim_window_secs: 3600n,
    remainder_window_secs: 3600n,
    status,
    created_at: 0n,
    delivery_deadline: 0n,
    advance1_deadline: BigInt(deadlineSecs),
    advance1_claimed: false,
    advance1_expired: false,
    advance2_deadline: 0n,
    advance2_claimed: false,
    advance2_expired: false,
    remainder_deadline: 0n,
    remainder_funded: false,
    contracted_quantity: 1_000,
    grade_price_bps: [10_000],
    delivered_quantity: 0,
    grade_index: 0,
    settlement_bps: 0,
    fx_resolved: false,
    fx_adjusted_total: 0n,
    fx_shortfall_amount: 0n,
    fx_shortfall_funded: false,
    fx_shortfall_deadline: 0n,
    dispute_pre_status: "Draft",
    dispute_deadline: 0n,
  } as Commitment;
}

function fakeProviders() {
  const sms: string[] = [];
  const email: string[] = [];
  return {
    sms,
    email,
    smsProvider: {
      name: "fake-sms",
      async send(to: string, text: string) {
        sms.push(`${to}:${text}`);
        return { messageId: "m" };
      },
    },
    emailProvider: {
      name: "fake-email",
      async send(message: { to: string; subject: string; text: string }) {
        email.push(`${message.to}:${message.subject}`);
        return { messageId: "m" };
      },
    },
  };
}

describe("deadline scheduler (#544)", () => {
  it("computes open windows and reminders for each party, including the now-can-act notice", () => {
    const deadlineSecs = Math.floor(Date.now() / 1000) + 10 * 24 * 60 * 60;
    const c = commitment("Locked", deadlineSecs);
    const windows = computeDeadlines(c as unknown as DeadlineFields);
    const advance = windows.find((w) => w.kind === "advance1_claim");
    expect(advance).toMatchObject({ responsible: [cooperative], counterparty: [buyer] });

    const reminders = desiredReminders("C...", c as unknown as DeadlineFields);
    expect(reminders.filter((r) => r.reminderKind === "t-7d" && r.recipient === cooperative)).toHaveLength(1);
    expect(reminders.filter((r) => r.reminderKind === "t-1d" && r.recipient === cooperative)).toHaveLength(1);
    expect(reminders.filter((r) => r.reminderKind === "at-close" && r.recipient === cooperative)).toHaveLength(1);
    expect(reminders.filter((r) => r.reminderKind === "window-open" && r.recipient === buyer)).toHaveLength(1);
  });

  it("sends SMS and email reminders exactly once, even when recomputed and dispatched repeatedly", async () => {
    const contractId = randomContractId();
    const deadlineSecs = Math.floor(Date.now() / 1000) + 10 * 24 * 60 * 60;
    const c = commitment("Locked", deadlineSecs);

    // Register both channels for the parties in this test only.
    const phoneB = `+234803${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
    const phoneC = `+234806${String(Math.floor(Math.random() * 10_000_000)).padStart(7, "0")}`;
    const buyerEmailTag = `buyer-${contractId.slice(0, 8)}@example.test`;
    const coopEmailTag = `coop-${contractId.slice(0, 8)}@example.test`;
    const phoneDigitsB = phoneB.replace(/\D/g, "");
    const phoneDigitsC = phoneC.replace(/\D/g, "");
    await pool.query(
      `INSERT INTO party_contacts (address, email, phone) VALUES
         ($1, $2, $3), ($4, $5, $6)
       ON CONFLICT (address) DO UPDATE SET email = EXCLUDED.email, phone = EXCLUDED.phone`,
      [buyer, buyerEmailTag, phoneB, cooperative, coopEmailTag, phoneC],
    );

    // Advance window: cooperative gets T-7d / T-1d / at-close on both
    // channels (6), buyer gets the window-open notice on both (2).
    const first = await recomputeSchedule(contractId, c as unknown as DeadlineFields);
    expect(first).toMatchObject({ created: 8, superseded: 0 });

    const again = await recomputeSchedule(contractId, c as unknown as DeadlineFields);
    expect(again).toMatchObject({ created: 0, superseded: 0 });

    const providers = fakeProviders();
    const atClose = new Date((deadlineSecs + 60) * 1000);
    // Use a fresh test-owned contract only: dispatch drains all due
    // rows, so restrict assertions to the recipient counts added by
    // this contract's reminders (recipients are this test's addresses).
    const result = await dispatchDueReminders({
      sms: providers.smsProvider,
      email: providers.emailProvider,
      now: atClose,
    });
    expect(result.sent).toBeGreaterThanOrEqual(8);
    expect(providers.sms.filter((m) => m.includes(phoneDigitsB) || m.includes(phoneDigitsC))).toHaveLength(4);
    expect(providers.email.filter((m) => m.startsWith(buyerEmailTag) || m.startsWith(coopEmailTag))).toHaveLength(4);

    // Nothing left due; a second dispatch sends no reminder again.
    const providersAfter = fakeProviders();
    const secondDispatch = await dispatchDueReminders({
      sms: providersAfter.smsProvider,
      email: providersAfter.emailProvider,
      now: atClose,
    });
    const relevant = [...providersAfter.sms, ...providersAfter.email].filter(
      (m) =>
        m.includes(phoneDigitsB) ||
        m.includes(phoneDigitsC) ||
        m.startsWith(buyerEmailTag) ||
        m.startsWith(coopEmailTag),
    );
    expect(relevant).toHaveLength(0);
    expect(secondDispatch.failed).toBe(0);

    // Recomputing after sent does not recreate or re-arm any of them.
    const afterSent = await recomputeSchedule(contractId, c as unknown as DeadlineFields);
    expect(afterSent.created).toBe(0);

    // A moved/returned window re-arms a superseded reminder, but a sent
    // one is never sent twice.
    const moved = commitment("Locked", deadlineSecs + 60);
    const moveResult = await recomputeSchedule(contractId, moved as unknown as DeadlineFields);
    expect(moveResult.created).toBe(8);
    const back = await recomputeSchedule(contractId, c as unknown as DeadlineFields);
    expect(back.created).toBe(0); // original rows are already sent, so they stay blocked
  });

  it("recalculates the schedule on every recorded observed event", async () => {
    const contractId = randomContractId();
    const deadlineSecs = Math.floor(Date.now() / 1000) + 5 * 24 * 60 * 60;
    const c = commitment("Locked", deadlineSecs);
    const event: CommitmentEvent = {
      id: "1",
      contractId,
      buyerAddress: buyer,
      cooperativeAddress: cooperative,
      warehouseAddress: warehouse,
      eventType: "status_changed",
      source: "observed",
      rpcEventId: null,
      ledgerSequence: null,
      txHash: null,
      statusFrom: "Draft",
      statusTo: "Locked",
      payload: commitmentSnapshot(c),
      occurredAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
    };
    let calls = 0;
    let seenDeadline = "";
    await handleRecordedEvent(event, {
      enqueueWebhooks: async () => 0,
      recomputeDeadlines: async (_event, fields) => {
        calls++;
        seenDeadline = String(fields.advance1_deadline);
      },
    });
    expect(calls).toBe(1);
    expect(seenDeadline).toBe(String(deadlineSecs));

    // An RPC event has no commitment view; it does not attempt a fake recompute.
    await handleRecordedEvent(
      { ...event, id: "2", source: "rpc", payload: { topics: [], value: {} } },
      {
        enqueueWebhooks: async () => 0,
        recomputeDeadlines: async () => {
          calls++;
        },
      },
    );
    expect(calls).toBe(1);
  });
});
