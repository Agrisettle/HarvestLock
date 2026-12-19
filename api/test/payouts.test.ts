import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../src/server.js";
import { pool } from "../src/db/pool.js";
import { eraseAllocationMember, recordAllocationMembers, stageAllocationMembers } from "../src/db/allocationMembers.js";
import {
  createPayouts,
  listPayouts,
  markCash,
  reissue,
  runPayouts,
  transition,
  TRANSITIONS,
  type PayoutStatus,
} from "../src/payouts/payouts.js";
import { adapterFor, sandboxAdapter, sdpModeFromEnv } from "../src/payouts/sdp.js";
import { reconcile, reconcileCommitment, type ReconcileInput } from "../src/payouts/reconcile.js";
import { sep53Hash, sessionMessage } from "../src/payouts/routes.js";
import type { Commitment } from "../src/stellar/client.js";

const HOUR = 3_600_000;
const operatorKey = "o".repeat(32);
const cooperative = Keypair.random();
const sent: string[] = [];
const sms = {
  name: "log" as const,
  send: async (to: string) => {
    sent.push(to);
    return { messageId: null };
  },
};

let app: FastifyInstance;
const seeded: string[] = [];
let contractId: string;
const adapter = sandboxAdapter(0);
// Far enough ahead that every retry delay has passed, short of escalation by age.
const later = (hours: number) => new Date(Date.now() + hours * HOUR);
const run = (now = new Date()) => runPayouts({ adapter, sms, now, log: () => {} });

/** A commitment with one member per phone number, each with an equal share. */
async function seed(...phones: string[]) {
  contractId = StrKey.encodeContract(randomBytes(32));
  seeded.push(contractId);
  await pool.query(
    `INSERT INTO commitments (contract_id, buyer_address, cooperative_address, warehouse_address, token_address,
       total_amount, advance1_bps, advance2_bps, claim_window_secs, status)
     VALUES ($1,'B',$2,'W','T',1000000,1500,2000,3600,'Locked')`,
    [contractId, cooperative.publicKey()],
  );
  const share = Math.floor(10_000 / phones.length);
  await recordAllocationMembers(contractId, stageAllocationMembers(phones.map((p) => ({ phoneNumber: p, shareBps: share }))));
  await createPayouts(contractId, "advance1", 1_000n, "test");
}

const only = async () => (await listPayouts(contractId))[0]!;

beforeAll(async () => {
  process.env.OPERATOR_API_KEY = operatorKey;
  app = await buildServer();
});
// The worker looks at every open payout, so each test starts with none.
beforeEach(async () => {
  await pool.query(
    "TRUNCATE payout_transitions, payout_invites, sdp_disbursements, sdp_webhook_events, payout_batches, payouts, sandbox_payments, reconciliation_reports",
  );
  sent.length = 0;
});
// Other test files page through the commitments table, so leave no rows behind.
afterEach(async () => {
  await pool.query("DELETE FROM commitments WHERE contract_id = ANY($1)", [seeded.splice(0)]);
});
afterAll(async () => {
  await app.close();
});

describe("SDP_MODE", () => {
  const testnet = { STELLAR_NETWORK_PASSPHRASE: Networks.TESTNET };
  const mainnet = { STELLAR_NETWORK_PASSPHRASE: Networks.PUBLIC };
  const creds = { SDP_BASE_URL: "https://sdp.example", SDP_TENANT_NAME: "tenant", SDP_API_KEY: "k" };

  it("defaults to off and allows the sandbox away from mainnet", () => {
    expect(sdpModeFromEnv(testnet)).toBe("off");
    expect(adapterFor("off")).toBeNull();
    expect(sdpModeFromEnv({ ...testnet, SDP_MODE: "sandbox" })).toBe("sandbox");
  });

  it("allows live mode on mainnet when the SDP client is configured", () => {
    expect(sdpModeFromEnv({ ...mainnet, SDP_MODE: "live", ...creds })).toBe("live");
    expect(sdpModeFromEnv({ ...mainnet, SDP_MODE: "live", SDP_BASE_URL: "https://sdp.example", SDP_TENANT_NAME: "tenant", SDP_OPERATOR_EMAIL: "a@b.c", SDP_OPERATOR_PASSWORD: "pw" })).toBe("live");
  });

  it.each([
    [{ ...testnet, SDP_MODE: "live", ...creds }, /refused unless the network is mainnet/],
    [{ ...mainnet, SDP_MODE: "sandbox" }, /refused on mainnet/],
    [{ ...mainnet, SDP_MODE: "live" }, /needs SDP_BASE_URL and SDP_TENANT_NAME/],
    [{ ...mainnet, SDP_MODE: "live", SDP_BASE_URL: "https://sdp.example", SDP_TENANT_NAME: "t" }, /SDP_API_KEY or SDP_OPERATOR_EMAIL/],
    [{ ...testnet, SDP_MODE: "on" }, /off, sandbox or live/],
  ])("refuses to start with %o", (env, message) => {
    expect(() => sdpModeFromEnv(env)).toThrow(message);
  });
});

describe("payout state machine", () => {
  it("allows exactly the listed moves and records each one", async () => {
    await seed("+2348030000009");
    const id = (await only()).id;
    const states = Object.keys(TRANSITIONS) as PayoutStatus[];
    for (const from of states) {
      for (const to of states) {
        await pool.query("UPDATE payouts SET status = $2 WHERE id = $1", [id, from]);
        const move = transition(id, to, "tester");
        if (TRANSITIONS[from].includes(to)) await move;
        else await expect(move).rejects.toThrow(`a ${from} payout cannot become ${to}`);
      }
    }
    const { rows } = await pool.query("SELECT from_status, to_status FROM payout_transitions WHERE actor = 'tester'");
    expect(rows).toHaveLength(states.reduce((n, s) => n + TRANSITIONS[s].length, 0));
  });

  it("creates each member's payout once", async () => {
    await seed("+2348030000009", "+2348030000008");
    expect(await createPayouts(contractId, "advance1", 1_000n, "test")).toBe(0);
    expect((await listPayouts(contractId)).map((p) => p.amount)).toEqual(["500", "500"]);
  });

  it("pays, without paying twice on a second run", async () => {
    await seed("+2348030000009");
    await run();
    await run();
    expect((await only()).status).toBe("paid");
    expect(await adapter.list(contractId)).toHaveLength(1);
  });

  it("retries three times, then escalates and stops", async () => {
    await seed("+2348030000001");
    for (let hours = 0; hours <= 96; hours += 25) await run(later(hours));
    await run(later(120));
    const p = await only();
    expect(p).toMatchObject({ status: "failed", attempts: 4, next_retry_at: null });
    expect(p.escalated_at).not.toBeNull();
    expect(await adapter.list(contractId)).toHaveLength(4);
  });

  it("reminds an unclaimed member every two days and escalates after seven", async () => {
    await seed("+2348030000002");
    await run();
    await run(later(1));
    expect((await only()).status).toBe("unclaimed");
    expect(sent).toHaveLength(1);
    await run(later(49));
    expect(sent).toHaveLength(2);
    expect((await only()).escalated_at).toBeNull();
    await run(later(24 * 7 + 1));
    expect((await only()).escalated_at).not.toBeNull();
  });

  it("withdraws the provider payment before a cash mark, and refuses once money has moved", async () => {
    await seed("+2348030000002");
    await run();
    const id = (await only()).id;
    await expect(markCash(adapter, id, "lead", "  ")).rejects.toThrow("reason is required");
    await markCash(adapter, id, "lead", "paid at the depot");
    expect((await only()).status).toBe("paid_cash");
    expect((await adapter.list(contractId))[0]!.status).toBe("cancelled");

    await seed("+2348030000009");
    const unsynced = await only();
    // Sent and paid, but the worker has not heard back yet.
    await adapter.send({ key: `${unsynced.id}:0`, contractId, phone: "+2348030000009", amount: unsynced.amount });
    await expect(markCash(adapter, unsynced.id, "lead", "cash")).rejects.toThrow("already paid");
    expect((await only()).status).toBe("pending");
  });

  it("resends under a new key after withdrawing the old payment", async () => {
    await seed("+2348030000002");
    await run();
    await reissue(adapter, (await only()).id, "lead");
    expect(await only()).toMatchObject({ status: "reissued", attempts: 1, external_id: null });
    await run();
    expect((await adapter.list(contractId)).map((p) => p.status).sort()).toEqual(["cancelled", "unclaimed"]);
  });

  it("forgets a corrected number on erasure", async () => {
    await seed("+2348030000009");
    const { member_id } = await only();
    await pool.query("UPDATE allocation_members SET payout_phone = '+2348030000007' WHERE id = $1", [member_id]);
    const { rows } = await pool.query("SELECT member_hash FROM allocation_members WHERE id = $1", [member_id]);
    await eraseAllocationMember(rows[0].member_hash);
    expect((await only()).phone).toBeNull();
  });
});

describe("reconciliation", () => {
  const now = new Date("2026-12-10T00:00:00Z");
  const clean = (): ReconcileInput => ({
    released: [{ tranche: "advance1", total: 1000n, releasedAt: new Date("2026-12-01T00:00:00Z") }],
    members: [{ id: "m1", shareBps: 5000 }],
    payouts: [{ id: "p1", memberId: "m1", tranche: "advance1", amount: "500", status: "paid", externalId: "e1" }],
    provider: [{ externalId: "e1", status: "paid", amount: "500" }],
    now,
    unpaidAfterDays: 3,
  });
  const kinds = (change: (input: ReconcileInput) => void) => {
    const input = clean();
    change(input);
    return reconcile(input).map((m) => m.kind);
  };

  it("finds nothing when the three sources agree", () => {
    expect(kinds(() => {})).toEqual([]);
  });

  it.each<[string, (i: ReconcileInput) => void, string[]]>([
    ["a member with no payout", (i) => ((i.payouts = []), (i.provider = [])), ["unpaid_member"]],
    ["a member unpaid for too long", (i) => ((i.payouts[0]!.status = "unclaimed"), (i.provider[0]!.status = "unclaimed")), ["unpaid_member"]],
    ["a payout to a non-member", (i) => (i.members = []), ["unknown_payout"]],
    ["a provider payment with no record", (i) => i.provider.push({ externalId: "e2", status: "paid", amount: "1" }), ["unknown_payout"]],
    ["a payment the provider lacks", (i) => (i.provider = []), ["missing_at_provider"]],
    ["records and provider disagreeing on status", (i) => (i.provider[0]!.status = "failed"), ["status_mismatch"]],
    ["a provider amount that differs", (i) => (i.provider[0]!.amount = "501"), ["amount_mismatch"]],
    ["a share that differs from the chain", (i) => (i.released[0]!.total = 2000n), ["amount_mismatch"]],
    ["money sent for an unreleased tranche", (i) => (i.released = []), ["payout_without_settlement"]],
  ])("reports %s", (_name, change, expected) => {
    expect(kinds(change)).toEqual(expected);
  });

  it("gives a young release time to be paid", () => {
    expect(kinds((i) => ((i.payouts = []), (i.provider = []), (i.released[0]!.releasedAt = now)))).toEqual([]);
  });

  it("stores a report the cooperative can download", async () => {
    await seed("+2348030000009");
    await run();
    const chain = { total_amount: 6667n, advance1_bps: 1500, advance1_claimed: true, advance2_claimed: false, status: "Locked" };
    const report = await reconcileCommitment(contractId, adapter, { readChain: async () => chain as unknown as Commitment });
    expect(report.mismatches).toEqual([]);
    const res = await app.inject({ url: `/commitments/${contractId}/reconciliation`, headers: { "x-operator-key": operatorKey } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-disposition"]).toContain("attachment");
    expect(res.json()).toMatchObject({ contractId, mismatches: [] });
  });
});

describe("payout routes", () => {
  const signedBy = (key: Keypair, contract = contractId, timestamp = String(Date.now())) => ({
    "x-timestamp": timestamp,
    "x-signature": Buffer.from(key.sign(sep53Hash(sessionMessage(contract, timestamp)))).toString("base64"),
  });

  it("shows the cooperative masked numbers only", async () => {
    await seed("+2348030000009");
    const res = await app.inject({ url: `/commitments/${contractId}/payouts`, headers: signedBy(cooperative) });
    expect(res.statusCode).toBe(200);
    expect(res.json().payouts[0]).toMatchObject({ phone: "•••• 0009", amount: "1000", status: "pending" });
    expect(res.body).not.toContain("2348030000009");
  });

  it("refuses anyone else, a stale signature and another commitment's signature", async () => {
    await seed("+2348030000009");
    const url = `/commitments/${contractId}/payouts`;
    for (const headers of [
      {},
      signedBy(Keypair.random()),
      signedBy(cooperative, contractId, String(Date.now() - HOUR)),
      signedBy(cooperative, StrKey.encodeContract(randomBytes(32))),
      { "x-operator-key": "wrong" },
    ]) {
      expect((await app.inject({ url, headers })).statusCode).toBe(403);
    }
    const id = (await only()).id;
    const res = await app.inject({ method: "POST", url: `/payouts/${id}/cash`, payload: { reason: "x" } });
    expect(res.statusCode).toBe(403);
  });

  it("lets the cooperative correct a number", async () => {
    await seed("+2348030000001");
    const id = (await only()).id;
    const post = (phoneNumber: string) =>
      app.inject({ method: "POST", url: `/payouts/${id}/phone`, headers: signedBy(cooperative), payload: { phoneNumber } });
    expect((await post("12")).statusCode).toBe(400);
    expect((await post("08030000009")).statusCode).toBe(200);
    await run();
    expect((await only()).status).toBe("paid");
  });
});
