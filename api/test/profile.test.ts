import "dotenv/config";
import { describe, it, expect } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { pool } from "../src/db/pool.js";
import { setProfileVisibility } from "../src/db/profileVisibility.js";
import { getPublicProfile, ProfileNotPublicError } from "../src/profile.js";
import { recordCooperativeForfeiture, recomputeStanding, recordStandingEvent } from "../src/db/reputation.js";

function randomAddress(): string {
  return Keypair.random().publicKey();
}

function randomContractId(): string {
  return `CFAKE${Keypair.random().publicKey()}`;
}

async function insertSettledCommitment(contractId: string, buyer: string, cooperative: string): Promise<void> {
  await pool.query(
    `INSERT INTO commitments (contract_id, buyer_address, cooperative_address, warehouse_address, token_address, total_amount, advance1_bps, advance2_bps, claim_window_secs, status)
     VALUES ($1, $2, $3, $4, $4, 1000000, 1000, 1000, 3600, 'Settled')`,
    [contractId, buyer, cooperative, randomAddress()],
  );
}

describe("public reputation profile (#569)", () => {
  it("a buyer's profile is public by default with no opt-out row", async () => {
    const buyer = randomAddress();
    const profile = await getPublicProfile(buyer, "buyer");
    expect(profile.role).toBe("buyer");
    expect(profile.barred).toBe(false);
  });

  it("a cooperative's profile is private until it opts in", async () => {
    const cooperative = randomAddress();
    await expect(getPublicProfile(cooperative, "cooperative")).rejects.toBeInstanceOf(ProfileNotPublicError);

    await setProfileVisibility(cooperative, "cooperative", true);
    const profile = await getPublicProfile(cooperative, "cooperative");
    expect(profile.role).toBe("cooperative");
  });

  it("a buyer can opt out, which then hides the profile", async () => {
    const buyer = randomAddress();
    await setProfileVisibility(buyer, "buyer", false);
    await expect(getPublicProfile(buyer, "buyer")).rejects.toBeInstanceOf(ProfileNotPublicError);
  });

  it("figures match the reputation engine exactly -- no separate aggregate to drift", async () => {
    const cooperative = randomAddress();
    await setProfileVisibility(cooperative, "cooperative", true);

    const contractId = randomContractId();
    await insertSettledCommitment(contractId, randomAddress(), cooperative);
    await recordStandingEvent(cooperative, contractId, "on_time_delivery");
    await recomputeStanding(cooperative);

    const profile = await getPublicProfile(cooperative, "cooperative");
    expect(profile.completedCommitments).toBe(1);
    expect(profile.onTimeRate).toBe(1);
    expect(profile.completedCommitmentContractIds).toEqual([contractId]);
  });

  it("exposes strikes and bar status from the same party_standing row used elsewhere", async () => {
    const cooperative = randomAddress();
    await setProfileVisibility(cooperative, "cooperative", true);
    await recordCooperativeForfeiture(cooperative, randomContractId());
    await recordCooperativeForfeiture(cooperative, randomContractId());
    await recordCooperativeForfeiture(cooperative, randomContractId());
    await recomputeStanding(cooperative);

    const profile = await getPublicProfile(cooperative, "cooperative");
    expect(profile.strikeCount).toBe(3);
    expect(profile.barred).toBe(true);
  });

  it("never includes a counterparty address, amount, or other PII", async () => {
    const cooperative = randomAddress();
    await setProfileVisibility(cooperative, "cooperative", true);
    const buyer = randomAddress();
    await insertSettledCommitment(randomContractId(), buyer, cooperative);

    const profile = await getPublicProfile(cooperative, "cooperative");
    const serialized = JSON.stringify(profile);
    expect(serialized).not.toContain(buyer);
  });
});
