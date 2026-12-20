import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Account, Contract, Keypair, StrKey, TransactionBuilder, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { buildServer } from "../src/server.js";
import * as clientModule from "../src/stellar/client.js";
import * as txModule from "../src/stellar/tx.js";
import type { ArbitrationView } from "../src/arbiter.js";
import type { Commitment } from "../src/stellar/client.js";
import { pool } from "../src/db/pool.js";
import { signMessageForTest } from "../src/mediation.js";
import { ALLOWED_OUTCOMES, declarationMessage, queueSessionMessage, rulingMessage } from "../src/arbiter.js";
import { callMatchesRuling } from "../src/arbiterRoutes.js";

/**
 * Issue #580. Postgres is real; the chain is faked at the module boundary
 * (getCommitment, getArbiters, getArbitrationView, buildInvokeTransaction,
 * getContractInvocation).
 */

const NOW = 1_800_000_000;
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildServer({ arbiterNowSecs: () => NOW });
});
afterAll(async () => {
  await app.close();
});
afterEach(() => vi.restoreAllMocks());

interface FakeDispute {
  contractId: string;
  commitment: Commitment;
  arbiters: string[];
  view: ArbitrationView;
}

const disputes = new Map<string, FakeDispute>();

function fakeChain() {
  vi.spyOn(clientModule, "getCommitment").mockImplementation(async (id) => {
    const d = disputes.get(id);
    if (!d) throw new Error(`unknown contract ${id}`);
    return d.commitment;
  });
  vi.spyOn(clientModule, "getArbiters").mockImplementation(async (id) => disputes.get(id)?.arbiters ?? []);
  vi.spyOn(clientModule, "getArbitrationView").mockImplementation(async (id) => disputes.get(id)!.view);
  return vi.spyOn(txModule, "buildInvokeTransaction").mockImplementation(async (o) => `unsigned:${o.method}`);
}

const escalation = (arbiter: string, reason = "Quantity", deadline = NOW - 60): ArbitrationView => ({
  escalation: { arbiter, negotiation_window_secs: 3600n },
  arbiter: null,
  context: { reason, escalation_deadline: BigInt(deadline), escalated: false },
  arbitration: null,
});

const funded = (arbiter: string, phase: string, rulingDeadline = 0): ArbitrationView => ({
  escalation: null,
  arbiter: { arbiter, fee_amount: 1000n, buyer_fee_bps: 5000, bond_amount: 500n, ruling_window_secs: 86_400n },
  context: { reason: "Other", escalation_deadline: 0n, escalated: false },
  arbitration: { phase, buyer_fee_funded: true, cooperative_fee_funded: true, bond_held: 0n, ruling_deadline: BigInt(rulingDeadline) },
});

/** Puts a commitment in the cache with `cachedStatus` and on the fake chain with `chainStatus`. */
async function addDispute(arbiters: string[], view: ArbitrationView, cachedStatus = "Disputed", chainStatus = "Disputed") {
  const contractId = StrKey.encodeContract(randomBytes(32));
  const parties = [Keypair.random(), Keypair.random(), Keypair.random()].map((k) => k.publicKey());
  const commitment = {
    buyer: parties[0],
    cooperative: parties[1],
    warehouse_operator: parties[2],
    status: chainStatus,
    dispute_deadline: BigInt(NOW + 86_400),
  } as unknown as Commitment;
  await pool.query(
    `INSERT INTO commitments (contract_id, buyer_address, cooperative_address, warehouse_address, token_address, total_amount, advance1_bps, advance2_bps, claim_window_secs, status)
     VALUES ($1, $2, $3, $4, $2, 1000, 1000, 1000, 60, $5)`,
    [contractId, parties[0], parties[1], parties[2], cachedStatus],
  );
  const d = { contractId, commitment, arbiters, view };
  disputes.set(contractId, d);
  return d;
}

function queue(arbiter: Keypair, address = arbiter.publicKey(), ts = String(NOW * 1000)) {
  return app.inject({
    method: "GET",
    url: `/arbiters/${address}/disputes`,
    headers: { "x-timestamp": ts, "x-signature": signMessageForTest(arbiter, queueSessionMessage(address, ts)) },
  });
}

function declare(arbiter: Keypair, contractId: string, hasConflict = false, statement = "I know none of the parties.") {
  const issuedAt = NOW;
  return app.inject({
    method: "POST",
    url: `/commitments/${contractId}/arbiter/declarations`,
    payload: {
      arbiterPublicKey: arbiter.publicKey(),
      hasConflict,
      statement,
      issuedAt,
      signature: signMessageForTest(arbiter, declarationMessage(contractId, issuedAt, { hasConflict, statement })),
    },
  });
}

function rule(
  arbiter: Keypair,
  contractId: string,
  r: { method?: "arbiter_rule" | "arbiter_rule_split"; outcome?: string; cooperativeBps?: number; text?: string } = {},
) {
  const ruling = {
    method: r.method ?? ("arbiter_rule" as const),
    outcome: (r.method === "arbiter_rule_split" ? "SplitFunds" : r.outcome ?? "SplitFunds") as "SplitFunds",
    cooperativeBps: r.cooperativeBps ?? 6000,
    text: r.text ?? "The weighbridge ticket and the warehouse reading agree on 6 t of the 10 t contracted.",
  };
  return app.inject({
    method: "POST",
    url: `/commitments/${contractId}/arbiter/rulings`,
    payload: {
      arbiterPublicKey: arbiter.publicKey(),
      ...ruling,
      issuedAt: NOW,
      signature: signMessageForTest(arbiter, rulingMessage(contractId, NOW, ruling)),
    },
  });
}

describe("arbiter queue (issue #580)", () => {
  it("shows each arbiter only the disputes assigned to them", async () => {
    fakeChain();
    const a = Keypair.random();
    const b = Keypair.random();
    const nobody = Keypair.random();
    const a1 = await addDispute([a.publicKey()], escalation(a.publicKey()));
    const a2 = await addDispute([a.publicKey()], funded(a.publicKey(), "FeeFunded"));
    const b1 = await addDispute([b.publicKey()], escalation(b.publicKey()));
    // Assigned to a, but no longer disputed: settled in the cache, or
    // resolved on chain since the cache last saw it.
    await addDispute([a.publicKey()], escalation(a.publicKey()), "Settled", "Settled");
    await addDispute([a.publicKey()], escalation(a.publicKey()), "Disputed", "Active");

    const forA = await queue(a);
    expect(forA.statusCode).toBe(200);
    expect(forA.json().disputes.map((d: { contractId: string }) => d.contractId).sort()).toEqual([a1.contractId, a2.contractId].sort());

    const forB = await queue(b);
    expect(forB.json().disputes.map((d: { contractId: string }) => d.contractId)).toEqual([b1.contractId]);

    expect((await queue(nobody)).json().disputes).toEqual([]);
  });

  it("refuses a queue read without the arbiter's own fresh signature", async () => {
    fakeChain();
    const a = Keypair.random();
    const b = Keypair.random();
    // b signing for a's address.
    const ts = String(NOW * 1000);
    const forged = await app.inject({
      method: "GET",
      url: `/arbiters/${a.publicKey()}/disputes`,
      headers: { "x-timestamp": ts, "x-signature": signMessageForTest(b, queueSessionMessage(a.publicKey(), ts)) },
    });
    expect(forged.statusCode).toBe(403);
    expect((await queue(a, a.publicKey(), String((NOW - 3600) * 1000))).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: `/arbiters/${a.publicKey()}/disputes` })).statusCode).toBe(403);
  });

  it("lists what is open: the reason's outcomes after the negotiation window, accept once the fee is funded", async () => {
    fakeChain();
    const a = Keypair.random();
    await addDispute([a.publicKey()], escalation(a.publicKey(), "NonDelivery"));
    await addDispute([a.publicKey()], escalation(a.publicKey(), "Payment", NOW + 600));
    await addDispute([a.publicKey()], funded(a.publicKey(), "FeeFunded"));
    const items = (await queue(a)).json().disputes as { reason: string; actions: Record<string, { open: boolean; outcomes?: string[] } | null> }[];
    const byReason = (r: string) => items.find((i) => i.reason === r && i.actions.rule)!;
    expect(byReason("NonDelivery").actions.rule).toMatchObject({ open: true, outcomes: ALLOWED_OUTCOMES.NonDelivery });
    expect(byReason("Payment").actions.rule).toMatchObject({ open: false });
    const fundedItem = items.find((i) => i.actions.accept)!;
    expect(fundedItem.actions.accept).toMatchObject({ open: true });
    expect(fundedItem.actions.ruleSplit).toMatchObject({ open: false });
    expect(fundedItem.actions.rule).toBeNull();
  });
});

describe("declarations and rulings", () => {
  it("only lets an assigned arbiter declare, with a matching signature, once per signature", async () => {
    fakeChain();
    const a = Keypair.random();
    const d = await addDispute([a.publicKey()], escalation(a.publicKey()));
    expect((await declare(Keypair.random(), d.contractId)).statusCode).toBe(403);

    const forged = await app.inject({
      method: "POST",
      url: `/commitments/${d.contractId}/arbiter/declarations`,
      payload: {
        arbiterPublicKey: a.publicKey(),
        hasConflict: false,
        statement: "x",
        issuedAt: NOW,
        signature: signMessageForTest(a, declarationMessage(d.contractId, NOW, { hasConflict: true, statement: "x" })),
      },
    });
    expect(forged.statusCode).toBe(403);

    const ok = await declare(a, d.contractId);
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ arbiter: a.publicKey(), hasConflict: false });
    expect((await declare(a, d.contractId)).statusCode).toBe(409);
  });

  it("won't build a ruling before a declaration, or after a declared conflict", async () => {
    const build = fakeChain();
    const a = Keypair.random();
    const d = await addDispute([a.publicKey()], escalation(a.publicKey()));
    const none = await rule(a, d.contractId);
    expect(none.statusCode).toBe(409);
    expect(none.json().message).toMatch(/declare/);

    expect((await declare(a, d.contractId, true, "The cooperative's chair is my cousin.")).statusCode).toBe(201);
    const conflicted = await rule(a, d.contractId);
    expect(conflicted.statusCode).toBe(409);
    expect(conflicted.json().message).toMatch(/recuse/);
    expect(build).not.toHaveBeenCalled();
  });

  it("refuses outcomes the dispute's reason doesn't allow, and rulings before the window opens", async () => {
    const build = fakeChain();
    const a = Keypair.random();
    const nonDelivery = await addDispute([a.publicKey()], escalation(a.publicKey(), "NonDelivery"));
    await declare(a, nonDelivery.contractId);
    const res = await rule(a, nonDelivery.contractId, { outcome: "SplitFunds", cooperativeBps: 5000 });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/allows Resume, CancelAndRefund, ForfeitToBuyer/);

    const early = await addDispute([a.publicKey()], escalation(a.publicKey(), "Quantity", NOW + 600));
    await declare(a, early.contractId);
    expect((await rule(a, early.contractId)).statusCode).toBe(409);

    expect((await rule(a, nonDelivery.contractId, { outcome: "Resume", cooperativeBps: 10 })).statusCode).toBe(400);
    expect(build).not.toHaveBeenCalled();
  });

  it("stores the ruling, returns its transaction, and publishes it once that transaction is on chain", async () => {
    const build = fakeChain();
    const a = Keypair.random();
    const d = await addDispute([a.publicKey()], escalation(a.publicKey()));
    await declare(a, d.contractId);

    const res = await rule(a, d.contractId, { outcome: "SplitFunds", cooperativeBps: 6000 });
    expect(res.statusCode).toBe(201);
    const { ruling, xdr: unsigned } = res.json();
    expect(unsigned).toBe("unsigned:arbiter_rule");
    const args = build.mock.calls[0]![0].args!;
    expect(args[0]!.toXDR("base64")).toBe(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("SplitFunds")]).toXDR("base64"));
    expect(args[1]!.toXDR("base64")).toBe(nativeToScVal(6000, { type: "u32" }).toXDR("base64"));
    expect(ruling).toMatchObject({ outcome: "SplitFunds", cooperativeBps: 6000, txHash: null });

    const publicBefore = await app.inject({ method: "GET", url: `/commitments/${d.contractId}/rulings` });
    expect(publicBefore.json().rulings).toEqual([]);

    const hash = randomBytes(32).toString("hex");
    const link = (h = hash) =>
      app.inject({ method: "POST", url: `/commitments/${d.contractId}/arbiter/rulings/${ruling.id}/execution`, payload: { txHash: h } });
    const invocation = vi.spyOn(txModule, "getContractInvocation");

    invocation.mockResolvedValueOnce({ status: "NOT_FOUND" });
    expect((await link()).statusCode).toBe(409);
    invocation.mockResolvedValueOnce({
      status: "SUCCESS",
      call: { contractId: d.contractId, functionName: "arbiter_rule", args: [["SplitFunds"], 5000] },
    });
    expect((await link()).statusCode).toBe(409);
    invocation.mockResolvedValueOnce({
      status: "SUCCESS",
      call: { contractId: d.contractId, functionName: "arbiter_rule", args: [["SplitFunds"], 6000] },
    });
    const linked = await link();
    expect(linked.statusCode).toBe(200);
    expect(linked.json().txHash).toBe(hash);
    expect((await link(randomBytes(32).toString("hex"))).statusCode).toBe(409);

    const published = (await app.inject({ method: "GET", url: `/commitments/${d.contractId}/rulings` })).json();
    expect(published.rulings).toHaveLength(1);
    expect(published.rulings[0]).toMatchObject({
      arbiter: a.publicKey(),
      outcome: "SplitFunds",
      cooperativeBps: 6000,
      txHash: hash,
      declaration: { hasConflict: false, statement: "I know none of the parties." },
    });
    expect(published.rulings[0].text).toMatch(/weighbridge/);
  });

  it("takes the fee-funded path: accept once funded, then a split within the ruling window", async () => {
    const build = fakeChain();
    const a = Keypair.random();
    const d = await addDispute([a.publicKey()], funded(a.publicKey(), "Funding"));
    await declare(a, d.contractId);
    const accept = () =>
      app.inject({ method: "POST", url: `/commitments/${d.contractId}/tx/accept-arbitration`, payload: { sourcePublicKey: a.publicKey() } });

    expect((await accept()).statusCode).toBe(409);
    d.view = funded(a.publicKey(), "FeeFunded");
    expect((await accept()).json()).toEqual({ xdr: "unsigned:accept_arbitration" });

    expect((await rule(a, d.contractId, { method: "arbiter_rule_split", cooperativeBps: 2500 })).statusCode).toBe(409);
    d.view = funded(a.publicKey(), "Accepted", NOW + 60);
    // The escalation-only call isn't theirs to make.
    expect((await rule(a, d.contractId, { method: "arbiter_rule", outcome: "Resume", cooperativeBps: 0 })).statusCode).toBe(409);
    const split = await rule(a, d.contractId, { method: "arbiter_rule_split", cooperativeBps: 2500 });
    expect(split.statusCode).toBe(201);
    expect(build.mock.calls.at(-1)![0]).toMatchObject({ method: "arbiter_rule_split" });

    d.view = funded(a.publicKey(), "Accepted", NOW - 1);
    const late = await rule(a, d.contractId, { method: "arbiter_rule_split", cooperativeBps: 2500, text: "late" });
    expect(late.statusCode).toBe(409);
    expect(late.json().message).toMatch(/ruling window has passed/);
  });

  it("doesn't carry a declaration over from an earlier dispute", async () => {
    fakeChain();
    const a = Keypair.random();
    const d = await addDispute([a.publicKey()], escalation(a.publicKey()));
    await declare(a, d.contractId);
    // The API saw that dispute end; this is a new one.
    await pool.query(
      `INSERT INTO sms_events (contract_id, event_key, occurrence, suppressed, created_at) VALUES ($1, 'dispute_resolved', 1, true, now() + interval '1 second')`,
      [d.contractId],
    );
    const res = await rule(a, d.contractId);
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/declare/);
  });

  it("keeps rulings immutable in the database, apart from recording the transaction once", async () => {
    fakeChain();
    const a = Keypair.random();
    const d = await addDispute([a.publicKey()], escalation(a.publicKey()));
    await declare(a, d.contractId);
    const { ruling } = (await rule(a, d.contractId)).json();
    await expect(pool.query(`UPDATE arbiter_rulings SET ruling_text = 'edited' WHERE id = $1`, [ruling.id])).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM arbiter_rulings WHERE id = $1`, [ruling.id])).rejects.toThrow(/append-only/);
    await expect(pool.query(`DELETE FROM arbiter_declarations WHERE contract_id = $1`, [d.contractId])).rejects.toThrow(/append-only/);
    await pool.query(`UPDATE arbiter_rulings SET tx_hash = $2, executed_at = now() WHERE id = $1`, [ruling.id, "a".repeat(64)]);
    await expect(
      pool.query(`UPDATE arbiter_rulings SET tx_hash = $2, executed_at = now() WHERE id = $1`, [ruling.id, "b".repeat(64)]),
    ).rejects.toThrow(/append-only/);
  });
});

describe("reading the ruling back from chain", () => {
  it("decodes a confirmed transaction's contract call so it can be matched to the ruling", async () => {
    const contractId = StrKey.encodeContract(randomBytes(32));
    const source = Keypair.random();
    const tx = new TransactionBuilder(new Account(source.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015",
    })
      .addOperation(new Contract(contractId).call("arbiter_rule", xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("CancelAndRefund")]), nativeToScVal(0, { type: "u32" })))
      .setTimeout(60)
      .build();
    tx.sign(source);
    vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue({
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      envelopeXdr: tx.toEnvelope(),
    } as never);

    const got = await txModule.getContractInvocation("c".repeat(64));
    expect(got.call).toEqual({ contractId, functionName: "arbiter_rule", args: [["CancelAndRefund"], 0] });
    expect(callMatchesRuling(got.call!, { contract_id: contractId, method: "arbiter_rule", outcome: "CancelAndRefund", cooperative_bps: 0 })).toBe(true);
    expect(callMatchesRuling(got.call!, { contract_id: contractId, method: "arbiter_rule", outcome: "Resume", cooperative_bps: 0 })).toBe(false);
  });
});
