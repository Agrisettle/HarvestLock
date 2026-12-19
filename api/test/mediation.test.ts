import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { buildServer } from "../src/server.js";
import * as clientModule from "../src/stellar/client.js";
import * as multiPartyModule from "../src/stellar/multiParty.js";
import type { Commitment } from "../src/stellar/client.js";
import { pool } from "../src/db/pool.js";
import {
  SIGNATURE_MAX_AGE_SECS,
  mediationMessage,
  signMessageForTest,
  verifySignedMessage,
  type MediationAction,
} from "../src/mediation.js";

/**
 * Issue #582. Postgres is real (CI's service container); the chain is
 * faked at the module boundary: `getCommitment` returns a Disputed
 * commitment and `buildMultiPartyProposal` records what it was asked to
 * build, so the test can check an accepted offer stages exactly the right
 * contract call.
 */

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildServer();
});

afterAll(async () => {
  await app.close();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const now = () => Math.floor(Date.now() / 1000);

function setup(status = "Disputed", deadline = 1_900_000_000n) {
  const buyer = Keypair.random();
  const cooperative = Keypair.random();
  const warehouse = Keypair.random();
  const contractId = StrKey.encodeContract(randomBytes(32));
  const commitment = {
    buyer: buyer.publicKey(),
    cooperative: cooperative.publicKey(),
    warehouse_operator: warehouse.publicKey(),
    status,
    dispute_deadline: deadline,
  } as unknown as Commitment;
  vi.spyOn(clientModule, "getCommitment").mockImplementation(async () => commitment);
  const build = vi.spyOn(multiPartyModule, "buildMultiPartyProposal").mockImplementation(async () => ({
    funcXdr: "FUNC",
    sorobanDataXdr: "DATA",
    entries: [
      { address: buyer.publicKey(), entryXdr: "ENTRY_B" },
      { address: cooperative.publicKey(), entryXdr: "ENTRY_C" },
    ],
  }));
  return { buyer, cooperative, warehouse, contractId, commitment, build };
}

function signed(kp: Keypair, contractId: string, action: MediationAction, issuedAt = now()) {
  return { issuedAt, signature: signMessageForTest(kp, mediationMessage(contractId, issuedAt, action)) };
}

async function post(url: string, payload: object) {
  return app.inject({ method: "POST", url, payload });
}

async function offer(kp: Keypair, contractId: string, terms: { offerType: "resume" | "split"; cooperativeBps?: number }, body = "Accept grade B at 92%") {
  const action: MediationAction = { action: "offer", offerType: terms.offerType, cooperativeBps: terms.cooperativeBps ?? null, body };
  return post(`/commitments/${contractId}/mediation/offers`, {
    authorPublicKey: kp.publicKey(),
    ...terms,
    body,
    ...signed(kp, contractId, action),
  });
}

async function accept(kp: Keypair, contractId: string, offerId: string) {
  return post(`/commitments/${contractId}/mediation/offers/${offerId}/accept`, {
    accepterPublicKey: kp.publicKey(),
    ...signed(kp, contractId, { action: "accept", offerId }),
  });
}

describe("signed messages (SEP-53)", () => {
  it("verifies a signature only for the signer and the exact text", () => {
    const kp = Keypair.random();
    const sig = signMessageForTest(kp, "hello");
    expect(verifySignedMessage(kp.publicKey(), "hello", sig)).toBe(true);
    expect(verifySignedMessage(kp.publicKey(), "hello!", sig)).toBe(false);
    expect(verifySignedMessage(Keypair.random().publicKey(), "hello", sig)).toBe(false);
    expect(verifySignedMessage(kp.publicKey(), "hello", "not-base64-of-64-bytes")).toBe(false);
  });

  it("puts the terms a party agrees to in the text they sign", () => {
    const text = mediationMessage("CABC", 1_800_000_000, {
      action: "offer",
      offerType: "split",
      cooperativeBps: 9_200,
      body: "Accept grade B at 92%",
    });
    expect(text).toBe(
      [
        "HarvestLock mediation v1",
        "contract: CABC",
        "issued: 1800000000",
        "action: offer",
        "offer: split",
        "cooperative_bps: 9200",
        "text: Accept grade B at 92%",
      ].join("\n"),
    );
  });
});

describe("mediation thread (issue #582)", { timeout: 20_000 }, () => {
  it("records a signed message from a party and lists it in the thread", async () => {
    const { buyer, contractId } = setup();
    const res = await post(`/commitments/${contractId}/mediation/messages`, {
      authorPublicKey: buyer.publicKey(),
      body: "The moisture reading was taken before drying.",
      ...signed(buyer, contractId, { action: "message", body: "The moisture reading was taken before drying." }),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ kind: "message", author: buyer.publicKey() });

    const thread = await app.inject({ method: "GET", url: `/commitments/${contractId}/mediation` });
    expect(thread.json()).toMatchObject({ disputed: true, disputeDeadline: "1900000000" });
    expect(thread.json().entries).toHaveLength(1);
    expect(verifySignedMessage(buyer.publicKey(), thread.json().entries[0].signedMessage, thread.json().entries[0].signature)).toBe(true);
  });

  it("refuses an unsigned, mis-signed, stale or replayed request", async () => {
    const { buyer, cooperative, contractId } = setup();
    const body = "hi";
    const url = `/commitments/${contractId}/mediation/messages`;
    const good = signed(buyer, contractId, { action: "message", body });

    expect((await post(url, { authorPublicKey: buyer.publicKey(), body, issuedAt: now() })).statusCode).toBe(403);
    // Signed by the cooperative, claimed as the buyer.
    const forged = signed(cooperative, contractId, { action: "message", body });
    expect((await post(url, { authorPublicKey: buyer.publicKey(), body, ...forged })).statusCode).toBe(403);
    // Signature over different text.
    expect((await post(url, { authorPublicKey: buyer.publicKey(), body: "hi there", ...good })).statusCode).toBe(403);
    const stale = signed(buyer, contractId, { action: "message", body }, now() - SIGNATURE_MAX_AGE_SECS - 5);
    expect((await post(url, { authorPublicKey: buyer.publicKey(), body, ...stale })).statusCode).toBe(400);

    expect((await post(url, { authorPublicKey: buyer.publicKey(), body, ...good })).statusCode).toBe(201);
    expect((await post(url, { authorPublicKey: buyer.publicKey(), body, ...good })).statusCode).toBe(409);
  });

  it("refuses an outsider, bad terms, and a commitment that isn't disputed", async () => {
    const { contractId } = setup();
    const outsider = Keypair.random();
    expect((await offer(outsider, contractId, { offerType: "resume" })).statusCode).toBe(403);

    const { buyer, contractId: c2 } = setup();
    expect((await offer(buyer, c2, { offerType: "split", cooperativeBps: 10_001 })).statusCode).toBe(400);
    expect((await offer(buyer, c2, { offerType: "split" })).statusCode).toBe(400);
    expect((await offer(buyer, c2, { offerType: "resume", cooperativeBps: 5_000 })).statusCode).toBe(400);
    const tooLong = "x".repeat(2001);
    expect((await offer(buyer, c2, { offerType: "resume" }, tooLong)).statusCode).toBe(400);

    const { cooperative, contractId: c3 } = setup("Locked");
    expect((await offer(cooperative, c3, { offerType: "resume" })).statusCode).toBe(409);
    const thread = await app.inject({ method: "GET", url: `/commitments/${c3}/mediation` });
    expect(thread.json()).toEqual({ disputed: false, disputeDeadline: null, entries: [] });
  });

  it("accepting a split offer stages resolve_dispute_split(cooperative_bps) for buyer and cooperative", async () => {
    const { buyer, cooperative, contractId, build } = setup();
    const made = await offer(cooperative, contractId, { offerType: "split", cooperativeBps: 9_200 });
    expect(made.statusCode).toBe(201);
    const offerId = made.json().id;

    const res = await accept(buyer, contractId, offerId);
    expect(res.statusCode).toBe(201);
    expect(build).toHaveBeenCalledTimes(1);
    const call = build.mock.calls[0]![0];
    expect(call.method).toBe("resolve_dispute_split");
    expect(call.sourcePublicKey).toBe(buyer.publicKey());
    expect(call.args).toHaveLength(1);
    const arg = call.args![0] as xdr.ScVal;
    // A u32 ScVal of 9200, the contract's `cooperative_bps: u32`.
    expect(arg.toXDR("base64")).toBe(nativeToScVal(9_200, { type: "u32" }).toXDR("base64"));
    expect(arg.toXDR("base64")).not.toBe(nativeToScVal(9_200, { type: "i128" }).toXDR("base64"));

    const { offer: acceptedOffer, proposal } = res.json();
    expect(acceptedOffer).toMatchObject({ status: "accepted", acceptedBy: buyer.publicKey(), proposalId: proposal.id });
    const { rows } = await pool.query("SELECT method, proposer_address, func_xdr FROM pending_multisig_proposals WHERE id = $1", [proposal.id]);
    expect(rows[0]).toEqual({ method: "resolve_dispute_split", proposer_address: buyer.publicKey(), func_xdr: "FUNC" });

    const thread = (await app.inject({ method: "GET", url: `/commitments/${contractId}/mediation` })).json();
    expect(thread.entries.map((e: { kind: string; body: string }) => `${e.kind}:${e.kind === "system" ? e.body : ""}`)).toEqual([
      "offer:",
      "system:offer_accepted",
    ]);
  });

  it("surfaces the staged split proposal on the existing resolve-dispute GET, for the apps' sign/finalize flow", async () => {
    const { buyer, cooperative, contractId } = setup();
    const offerId = (await offer(cooperative, contractId, { offerType: "split", cooperativeBps: 9_200 })).json().id;
    const { proposal } = (await accept(buyer, contractId, offerId)).json();
    const res = await app.inject({ method: "GET", url: `/commitments/${contractId}/tx/resolve-dispute/propose` });
    expect(res.json().proposal).toMatchObject({ id: proposal.id, method: "resolve_dispute_split" });
    // A second accept elsewhere in the thread is refused while it's in progress.
    const another = (await offer(cooperative, contractId, { offerType: "resume" })).json().id;
    expect((await accept(buyer, contractId, another)).statusCode).toBe(409);
  });

  it("accepting a resume offer stages the no-arg, three-party resolve_dispute", async () => {
    const { warehouse, cooperative, contractId, build } = setup();
    const offerId = (await offer(warehouse, contractId, { offerType: "resume" }, "Re-weigh at the depot and carry on")).json().id;
    const res = await accept(cooperative, contractId, offerId);
    expect(res.statusCode).toBe(201);
    expect(build.mock.calls[0]![0]).toMatchObject({ method: "resolve_dispute", sourcePublicKey: cooperative.publicKey(), args: undefined });
  });

  it("supersedes the other open offers, and refuses a second acceptance", async () => {
    const { buyer, cooperative, contractId } = setup();
    const first = (await offer(buyer, contractId, { offerType: "split", cooperativeBps: 8_000 })).json().id;
    const second = (await offer(cooperative, contractId, { offerType: "split", cooperativeBps: 9_500 })).json().id;
    expect((await accept(buyer, contractId, second)).statusCode).toBe(201);

    const entries = (await app.inject({ method: "GET", url: `/commitments/${contractId}/mediation` })).json().entries;
    expect(entries.find((e: { id: string }) => e.id === first).status).toBe("superseded");
    expect(entries.filter((e: { kind: string }) => e.kind === "system").map((e: { body: string }) => e.body).sort()).toEqual([
      "offer_accepted",
      "offer_superseded",
    ]);
    expect((await accept(cooperative, contractId, first)).statusCode).toBe(409);
  });

  it("only lets another party, and one the contract needs, accept", async () => {
    const { buyer, warehouse, contractId, build } = setup();
    const offerId = (await offer(buyer, contractId, { offerType: "split", cooperativeBps: 9_000 })).json().id;
    expect((await accept(buyer, contractId, offerId)).statusCode).toBe(403);
    // resolve_dispute_split is signed by buyer and cooperative only.
    expect((await accept(warehouse, contractId, offerId)).statusCode).toBe(403);
    expect(build).not.toHaveBeenCalled();
  });

  it("leaves the offer open when the contract rejects the staged call", async () => {
    const { buyer, cooperative, contractId, build } = setup();
    build.mockRejectedValueOnce(new Error("simulation failed for resolve_dispute_split"));
    const offerId = (await offer(cooperative, contractId, { offerType: "split", cooperativeBps: 9_000 })).json().id;
    expect((await accept(buyer, contractId, offerId)).statusCode).toBe(500);
    const entries = (await app.inject({ method: "GET", url: `/commitments/${contractId}/mediation` })).json().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe("open");
  });

  it("lets only the author withdraw an open offer", async () => {
    const { buyer, cooperative, contractId } = setup();
    const offerId = (await offer(buyer, contractId, { offerType: "resume" })).json().id;
    const url = `/commitments/${contractId}/mediation/offers/${offerId}/withdraw`;
    const byOther = await post(url, { authorPublicKey: cooperative.publicKey(), ...signed(cooperative, contractId, { action: "withdraw", offerId }) });
    expect(byOther.statusCode).toBe(403);
    const byAuthor = await post(url, { authorPublicKey: buyer.publicKey(), ...signed(buyer, contractId, { action: "withdraw", offerId }) });
    expect(byAuthor.statusCode).toBe(200);
    expect(byAuthor.json().status).toBe("withdrawn");
    expect((await accept(cooperative, contractId, offerId)).statusCode).toBe(409);
  });

  it("starts a fresh thread for a new dispute on the same commitment", async () => {
    const { buyer, contractId, commitment } = setup();
    await offer(buyer, contractId, { offerType: "resume" });
    (commitment as { dispute_deadline: bigint }).dispute_deadline = 1_950_000_000n;
    const thread = (await app.inject({ method: "GET", url: `/commitments/${contractId}/mediation` })).json();
    expect(thread).toMatchObject({ disputed: true, disputeDeadline: "1950000000", entries: [] });
  });

  it("rejects malformed IDs before touching the network", async () => {
    const { buyer, contractId } = setup();
    expect((await app.inject({ method: "GET", url: "/commitments/nope/mediation" })).statusCode).toBe(400);
    expect((await accept(buyer, contractId, "not-a-uuid")).statusCode).toBe(400);
  });
});
