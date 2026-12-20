import "dotenv/config";
import { describe, it, expect } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { recordCooperativeForfeiture, getStanding, listStandingEvents, recomputeStanding } from "../src/db/reputation.js";
import { submitAppeal, decideAppeal, getAppeal, listAppealsForAddress } from "../src/db/appeals.js";

/** Against the real local Postgres -- same discipline as test/reputation.test.ts. */

function randomAddress(): string {
  return Keypair.random().publicKey();
}

function randomContractId(): string {
  return `CFAKE${Keypair.random().publicKey()}`;
}

describe("appeals process for reputation strikes (#570)", () => {
  it("submitting an appeal for someone else's event is forbidden", async () => {
    const cooperative = randomAddress();
    await recordCooperativeForfeiture(cooperative, randomContractId());
    const [event] = await listStandingEvents(cooperative);

    await expect(
      submitAppeal({ address: randomAddress(), standingEventId: event!.id, evidenceNote: "not mine" }),
    ).rejects.toMatchObject({ code: "NOT_OWNER" });
  });

  it("submitting an appeal for a non-existent event 404s", async () => {
    await expect(
      submitAppeal({ address: randomAddress(), standingEventId: 999_999_999, evidenceNote: "x" }),
    ).rejects.toMatchObject({ code: "EVENT_NOT_FOUND" });
  });

  it("a second pending appeal against the same event is rejected", async () => {
    const cooperative = randomAddress();
    await recordCooperativeForfeiture(cooperative, randomContractId());
    const [event] = await listStandingEvents(cooperative);

    await submitAppeal({ address: cooperative, standingEventId: event!.id, evidenceNote: "flood, see attached" });
    await expect(
      submitAppeal({ address: cooperative, standingEventId: event!.id, evidenceNote: "again" }),
    ).rejects.toMatchObject({ code: "ALREADY_PENDING" });
  });

  it("granting an appeal excludes the event from the recomputed score and lifts a bar it caused", async () => {
    const cooperative = randomAddress();
    await recordCooperativeForfeiture(cooperative, randomContractId());
    await recordCooperativeForfeiture(cooperative, randomContractId());
    await recordCooperativeForfeiture(cooperative, randomContractId());

    const barredBefore = await recomputeStanding(cooperative);
    expect(barredBefore.barred).toBe(true);
    expect(barredBefore.strikeCount).toBe(3);

    const events = await listStandingEvents(cooperative);
    const toAppeal = events[0]!;
    const appeal = await submitAppeal({
      address: cooperative,
      standingEventId: toAppeal.id,
      evidenceNote: "flood damaged the crop before delivery",
    });

    const decided = await decideAppeal(appeal.id, { granted: true, reviewer: "arbiter-1", reason: "weather, not bad faith" });
    expect(decided.status).toBe("granted");

    const after = await getStanding(cooperative);
    expect(after?.strike_count).toBe(2);
    expect(after?.barred).toBe(false);
  });

  it("denying an appeal leaves the event's score effect in place", async () => {
    const cooperative = randomAddress();
    await recordCooperativeForfeiture(cooperative, randomContractId());
    const [event] = await listStandingEvents(cooperative);
    const appeal = await submitAppeal({ address: cooperative, standingEventId: event!.id, evidenceNote: "x" });

    const decided = await decideAppeal(appeal.id, { granted: false, reviewer: "arbiter-1", reason: "no supporting evidence" });
    expect(decided.status).toBe("denied");

    const after = await recomputeStanding(cooperative);
    expect(after.strikeCount).toBe(1);
  });

  it("an already-decided appeal cannot be decided again", async () => {
    const cooperative = randomAddress();
    await recordCooperativeForfeiture(cooperative, randomContractId());
    const [event] = await listStandingEvents(cooperative);
    const appeal = await submitAppeal({ address: cooperative, standingEventId: event!.id, evidenceNote: "x" });
    await decideAppeal(appeal.id, { granted: false, reviewer: "arbiter-1", reason: "no evidence" });

    await expect(
      decideAppeal(appeal.id, { granted: true, reviewer: "arbiter-1", reason: "changed my mind" }),
    ).rejects.toMatchObject({ code: "ALREADY_DECIDED" });
  });

  it("every appeal and decision is listed for the address, audited", async () => {
    const cooperative = randomAddress();
    await recordCooperativeForfeiture(cooperative, randomContractId());
    const [event] = await listStandingEvents(cooperative);
    const appeal = await submitAppeal({ address: cooperative, standingEventId: event!.id, evidenceNote: "x" });
    await decideAppeal(appeal.id, { granted: false, reviewer: "arbiter-1", reason: "no evidence" });

    const listed = await listAppealsForAddress(cooperative);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ status: "denied", reviewer: "arbiter-1" });

    const fetched = await getAppeal(appeal.id);
    expect(fetched?.decision_reason).toBe("no evidence");
  });
});
