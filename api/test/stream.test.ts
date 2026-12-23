import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { buildServer } from "../src/server.js";
import { pool } from "../src/db/pool.js";
import type { Commitment } from "../src/stellar/client.js";
import { recordObservedEvent, type CommitmentEvent } from "../src/events/store.js";
import { sep53Hash } from "../src/payouts/routes.js";
import { streamMessage } from "../src/events/stream.js";

/**
 * Issue #541 acceptance: reconnect resumes without missed events.
 * Real HTTP server on an ephemeral port (SSE needs a socket, inject
 * would buffer the whole stream), real Postgres for the event log.
 * The stream is authorised by operator key or party SEP-53 signature
 * (there is no session layer yet — see src/events/stream.ts).
 */

const OPERATOR_KEY = "stream-test-operator-key-0123456789abcdef";

function randomContractId(): string {
  return StrKey.encodeContract(randomBytes(32));
}

const buyer = Keypair.random();
const cooperative = Keypair.random();
const warehouse = Keypair.random();
const outsider = Keypair.random();

function commitment(status: string, overrides: Partial<Commitment> = {}): Commitment {
  return {
    buyer: buyer.publicKey(),
    cooperative: cooperative.publicKey(),
    warehouse_operator: warehouse.publicKey(),
    token: Keypair.random().publicKey(),
    total_amount: 1_000_000_000n,
    advance1_bps: 1500,
    advance2_bps: 2000,
    claim_window_secs: 3600n,
    remainder_window_secs: 3600n,
    status,
    created_at: 0n,
    delivery_deadline: 0n,
    advance1_deadline: 0n,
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
    ...overrides,
  } as Commitment;
}

let app: FastifyInstance;
let baseUrl: string;
let contractId: string;

beforeAll(async () => {
  process.env.OPERATOR_API_KEY = OPERATOR_KEY;
  app = await buildServer();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("server did not bind a port");
  baseUrl = `http://127.0.0.1:${address.port}`;
  contractId = randomContractId();
  await pool.query(
    `INSERT INTO commitments
       (contract_id, buyer_address, cooperative_address, warehouse_address, token_address,
        total_amount, advance1_bps, advance2_bps, claim_window_secs, status)
     VALUES ($1, $2, $3, $4, $5, 1000, 1500, 2000, 3600, 'Draft')`,
    [contractId, buyer.publicKey(), cooperative.publicKey(), warehouse.publicKey(), Keypair.random().publicKey()],
  );
});

afterAll(async () => {
  await app.close();
});

interface Frame {
  id?: string;
  event: string;
  data: string;
}

async function readFrames(
  url: string,
  headers: Record<string, string>,
  until: (frames: Frame[]) => boolean,
  timeoutMs = 8_000,
): Promise<{ frames: Frame[]; status: number; close: () => void }> {
  const controller = new AbortController();
  const res = await fetch(url, { headers, signal: controller.signal });
  if (!res.ok || !res.body) {
    const text = res.body ? await res.text().catch(() => "") : "";
    return { frames: [], status: res.status, close: () => controller.abort() };
    void text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames: Frame[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (until(frames)) break;
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (block.startsWith(":")) {
        frames.push({ event: "comment", data: block });
        continue;
      }
      const frame: Frame = { event: "message", data: "" };
      for (const line of block.split("\n")) {
        if (line.startsWith("id: ")) frame.id = line.slice(4).trim();
        else if (line.startsWith("event: ")) frame.event = line.slice(7).trim();
        else if (line.startsWith("data: ")) frame.data += line.slice(6).trim();
      }
      frames.push(frame);
    }
  }
  return { frames, status: res.status, close: () => controller.abort() };
}

const statusFrames = (frames: Frame[]) => frames.filter((f) => f.event === "status_changed");

function partyHeaders(signer: Keypair, scope: { kind: "contract"; contractId: string } | { kind: "party"; address: string }): Record<string, string> {
  const timestamp = String(Date.now());
  const signature = signer.sign(sep53Hash(streamMessage(scope, timestamp)));
  return {
    "x-party-address": signer.publicKey(),
    "x-timestamp": timestamp,
    "x-signature": Buffer.from(signature).toString("base64"),
  };
}

describe("SSE streams (#541)", () => {
  it("rejects unauthenticated and non-party stream requests", async () => {
    const url = `${baseUrl}/v1/commitments/${contractId}/stream`;
    expect((await fetch(url)).status).toBe(403);
    expect((await fetch(url, { headers: partyHeaders(outsider, { kind: "contract", contractId }) })).status).toBe(403);
    expect((await fetch(url, { headers: { "x-operator-key": "wrong-key-wrong-key-wrong-key-00" } })).status).toBe(403);
    // A party signature over the wrong scope (party message for a contract stream) also fails.
    expect(
      (await fetch(url, { headers: partyHeaders(buyer, { kind: "party", address: buyer.publicKey() }) })).status,
    ).toBe(403);
  });

  it("streams live events to the operator and to a signing party", async () => {
    const url = `${baseUrl}/v1/commitments/${contractId}/stream`;
    const reading = readFrames(url, { "x-operator-key": OPERATOR_KEY }, (f) => statusFrames(f).length >= 1);
    await new Promise((r) => setTimeout(r, 300));
    const recorded = await recordObservedEvent({ contractId, previousStatus: "Draft", commitment: commitment("Locked") });
    expect(recorded).not.toBeNull();
    const { frames, status, close } = await reading;
    close();
    expect(status).toBe(200);
    const [frame] = statusFrames(frames);
    expect(frame!.id).toBe(recorded!.id);
    expect(JSON.parse(frame!.data)).toMatchObject({ contractId, statusTo: "Locked", source: "observed" });
  });

  it("reconnect with Last-Event-ID resumes without missed or duplicated events", async () => {
    const url = `${baseUrl}/v1/commitments/${contractId}/stream`;
    const headers = { "x-operator-key": OPERATOR_KEY };

    // First connection: see a live transition, then disconnect.
    const firstReading = readFrames(url, headers, (f) => statusFrames(f).length >= 1);
    await new Promise((r) => setTimeout(r, 300));
    const e1 = await recordObservedEvent({ contractId, previousStatus: "Locked", commitment: commitment("Advance1Released") });
    const first = await firstReading;
    first.close();
    expect(statusFrames(first.frames).map((f) => f.id)).toContain(e1!.id);
    const firstId = Number(e1!.id);

    // Two transitions land while disconnected.
    const e2 = await recordObservedEvent({ contractId, previousStatus: "Advance1Released", commitment: commitment("CheckpointPassed") });
    const e3 = await recordObservedEvent({ contractId, previousStatus: "CheckpointPassed", commitment: commitment("Advance2Released") });
    expect(e2 && e3).toBeTruthy();

    // Reconnect resuming from the missed cursor: replay delivers e2+e3,
    // then a live e4 arrives on the same connection.
    const resumed = readFrames(`${url}?lastEventId=${firstId}`, headers, (f) => statusFrames(f).length >= 3);
    await new Promise((r) => setTimeout(r, 300));
    const e4 = await recordObservedEvent({ contractId, previousStatus: "Advance2Released", commitment: commitment("ReadyForDelivery") });
    const { frames, close } = await resumed;
    close();
    const ids = statusFrames(frames).map((f) => f.id);
    expect(ids).toEqual([e2!.id, e3!.id, e4!.id]);
    expect(new Set(ids).size).toBe(3);

    // The header form of the cursor works too (what EventSource sends):
    // replay delivers e2, e3 and the now-committed e4, nothing else.
    const head = await readFrames(url, { ...headers, "Last-Event-ID": String(firstId) }, (f) => statusFrames(f).length >= 3);
    head.close();
    expect(statusFrames(head.frames).map((f) => f.id)).toEqual([e2!.id, e3!.id, e4!.id]);
  });

  it("party stream carries only that party's commitments and only for that party", async () => {
    const url = `${baseUrl}/v1/parties/${buyer.publicKey()}/stream`;
    // Another party cannot open the buyer's stream.
    expect((await fetch(url, { headers: partyHeaders(cooperative, { kind: "party", address: buyer.publicKey() }) })).status).toBe(403);

    const reading = readFrames(url, partyHeaders(buyer, { kind: "party", address: buyer.publicKey() }), (f) => statusFrames(f).length >= 1);
    await new Promise((r) => setTimeout(r, 300));
    const recorded = (await recordObservedEvent({
      contractId,
      previousStatus: "ReadyForDelivery",
      commitment: commitment("Delivered"),
    })) as CommitmentEvent;
    const { frames, close } = await reading;
    close();
    expect(statusFrames(frames).map((f) => f.id)).toContain(recorded.id);
  });

  it("rejects a garbage cursor and a malformed contract id", async () => {
    const headers = { "x-operator-key": OPERATOR_KEY };
    expect((await fetch(`${baseUrl}/v1/commitments/${contractId}/stream?lastEventId=abc`, { headers })).status).toBe(400);
    expect((await fetch(`${baseUrl}/v1/commitments/not-a-contract/stream`, { headers })).status).toBe(400);
    expect((await fetch(`${baseUrl}/v1/parties/not-a-key/stream`, { headers })).status).toBe(400);
  });
});
