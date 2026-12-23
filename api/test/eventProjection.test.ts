import "dotenv/config";
import { describe, it, expect, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { pool } from "../src/db/pool.js";
import type { Commitment } from "../src/stellar/client.js";
import {
  compareProjectionToLive,
  foldCommitment,
  loadContractEvents,
  replayCommitments,
  type ProjectionEvent,
} from "../src/eventProjection.js";

const touchedContracts: string[] = [];

afterEach(async () => {
  for (const id of touchedContracts) {
    await pool.query(`DELETE FROM commitments WHERE contract_id = $1`, [id]);
    await pool.query(`DELETE FROM contract_events WHERE contract_id = $1`, [id]);
  }
  touchedContracts.length = 0;
});

function fakeContractId() {
  return `C${randomBytes(16).toString("hex").toUpperCase()}`;
}

async function insertEvent(event: ProjectionEvent) {
  await pool.query(
    `INSERT INTO contract_events
       (contract_id, event_id, ledger, tx_hash, event_index, topic, event_name, decoded_body, raw_topics, raw_data)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, '{}', '')`,
    [
      event.contractId,
      event.eventId,
      event.ledger,
      event.txHash,
      event.eventIndex,
      JSON.stringify(event.topic),
      event.eventName,
      JSON.stringify(event.body),
    ],
  );
}

function liveCommitment(overrides: {
  buyer: string;
  cooperative: string;
  warehouse: string;
  token: string;
  totalAmount: string;
  advance1Bps: number;
  advance2Bps: number;
  claimWindowSecs: string;
  contractedQuantity: number;
  status: string;
}): Commitment {
  return {
    buyer: overrides.buyer,
    cooperative: overrides.cooperative,
    warehouse_operator: overrides.warehouse,
    token: overrides.token,
    total_amount: BigInt(overrides.totalAmount),
    advance1_bps: overrides.advance1Bps,
    advance2_bps: overrides.advance2Bps,
    claim_window_secs: BigInt(overrides.claimWindowSecs),
    remainder_window_secs: 604800n,
    status: overrides.status,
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
    contracted_quantity: overrides.contractedQuantity,
    grade_price_bps: [10000, 9500, 9000],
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
  };
}

interface Fixture {
  name: string;
  contractId: string;
  terms: {
    buyer: string;
    cooperative: string;
    warehouse: string;
    token: string;
    totalAmount: string;
    advance1Bps: number;
    advance2Bps: number;
    claimWindowSecs: string;
    contractedQuantity: number;
  };
  events: Array<{ eventName: string; topic: unknown[]; body: Record<string, unknown>; ledger: number }>;
  live: Commitment;
}

/**
 * Testnet-shaped decoded event fixtures. `commitment_initialized` is the
 * genesis record the API writes from the initialize terms; the rest are the
 * escrow contract's own events as decoded by the indexer. `status_changed`
 * topics use the contract's enum shape (a one-element Vec), which the reducer
 * unwraps to the status name.
 */
function buildFixtures(): Fixture[] {
  const termsFor = () => {
    const buyer = Keypair.random().publicKey();
    return {
      buyer,
      cooperative: Keypair.random().publicKey(),
      warehouse: Keypair.random().publicKey(),
      token: `C${randomBytes(16).toString("hex").toUpperCase()}`,
      totalAmount: "1000000000",
      advance1Bps: 1500,
      advance2Bps: 2000,
      claimWindowSecs: "3600",
      contractedQuantity: 1000,
    };
  };

  const initEvent = (contractId: string, terms: Fixture["terms"]) => ({
    eventName: "commitment_initialized",
    topic: ["commitment_initialized"],
    body: {
      buyer: terms.buyer,
      cooperative: terms.cooperative,
      warehouse_operator: terms.warehouse,
      token: terms.token,
      total_amount: terms.totalAmount,
      advance1_bps: terms.advance1Bps,
      advance2_bps: terms.advance2Bps,
      claim_window_secs: terms.claimWindowSecs,
      contracted_quantity: terms.contractedQuantity,
    },
    ledger: 0,
  });

  const statusEvent = (from: string, to: string, ledger: number) => ({
    eventName: "status_changed",
    topic: ["status_changed", [from], [to]],
    body: {},
    ledger,
  });

  const fixtures: Fixture[] = [];

  // 1. Locked commitment with the buyer reassigned after creation.
  {
    const contractId = fakeContractId();
    const terms = termsFor();
    const nextBuyer = Keypair.random().publicKey();
    fixtures.push({
      name: "lock + buyer reassignment",
      contractId,
      terms,
      events: [
        initEvent(contractId, terms),
        {
          eventName: "commitment_created",
          topic: ["commitment_created"],
          body: { meta: { crop: "Maize", region: "Kano", season: "2026", agreement_hash: "abc" } },
          ledger: 10,
        },
        statusEvent("Draft", "Locked", 11),
        {
          eventName: "buyer_reassigned",
          topic: ["buyer_reassigned", terms.buyer, nextBuyer],
          body: {},
          ledger: 12,
        },
      ],
      live: liveCommitment({ ...terms, buyer: nextBuyer, status: "Locked" }),
    });
  }

  // 2. Fully delivered commitment with grade/quantity recorded.
  {
    const contractId = fakeContractId();
    const terms = termsFor();
    fixtures.push({
      name: "ready for delivery + delivery confirmed",
      contractId,
      terms,
      events: [
        initEvent(contractId, terms),
        {
          eventName: "commitment_created",
          topic: ["commitment_created"],
          body: { meta: { crop: "Rice", region: "Kaduna", season: "2026", agreement_hash: "def" } },
          ledger: 20,
        },
        statusEvent("Draft", "Locked", 21),
        statusEvent("Locked", "ReadyForDelivery", 30),
        {
          eventName: "delivery_confirmed",
          topic: ["delivery_confirmed", 1],
          body: { delivered_quantity: 950, settlement_bps: 9500 },
          ledger: 31,
        },
        statusEvent("ReadyForDelivery", "Delivered", 32),
      ],
      live: liveCommitment({ ...terms, status: "Delivered" }),
    });
  }

  // 3. Long lifecycle ending in settlement.
  {
    const contractId = fakeContractId();
    const terms = termsFor();
    fixtures.push({
      name: "full lifecycle to settled",
      contractId,
      terms,
      events: [
        initEvent(contractId, terms),
        {
          eventName: "commitment_created",
          topic: ["commitment_created"],
          body: { meta: { crop: "Soy", region: "Benue", season: "2026", agreement_hash: "ghi" } },
          ledger: 40,
        },
        statusEvent("Draft", "Locked", 41),
        statusEvent("Locked", "Advance1Released", 42),
        statusEvent("Advance1Released", "CheckpointPassed", 43),
        statusEvent("CheckpointPassed", "Advance2Released", 44),
        statusEvent("Advance2Released", "ReadyForDelivery", 45),
        statusEvent("ReadyForDelivery", "Delivered", 46),
        statusEvent("Delivered", "Settled", 47),
      ],
      live: liveCommitment({ ...terms, status: "Settled" }),
    });
  }

  return fixtures;
}

describe("event-sourced commitments projection (#540)", () => {
  it("rebuilds commitment rows from events equal to live reads for all testnet fixtures", async () => {
    const fixtures = buildFixtures();

    for (const fixture of fixtures) {
      touchedContracts.push(fixture.contractId);

      for (let i = 0; i < fixture.events.length; i += 1) {
        const event = fixture.events[i]!;
        await insertEvent({
          eventId: `${fixture.contractId}-${event.ledger}-${i}`,
          contractId: fixture.contractId,
          ledger: event.ledger,
          txHash: `${fixture.contractId}-tx-${event.ledger}-${i}`,
          eventIndex: i,
          topic: event.topic,
          eventName: event.eventName,
          body: event.body,
        });
      }

      // Seed a stale, wrong cached row to prove replay truly rebuilds from
      // scratch rather than leaving old data behind.
      await pool.query(
        `INSERT INTO commitments
           (contract_id, buyer_address, cooperative_address, warehouse_address, token_address,
            total_amount, advance1_bps, advance2_bps, claim_window_secs, contracted_quantity, status)
         VALUES ($1, 'GSTALE', 'GSTALE', 'GSTALE', 'CSTALE', 1, 0, 0, 1, 1, 'Draft')`,
        [fixture.contractId],
      );

      const result = await replayCommitments({ contractId: fixture.contractId });
      expect(result.skipped).toEqual([]);
      expect(result.rows).toBe(1);

      // The reducer's folded output equals the live chain read.
      const folded = foldCommitment(fixture.contractId, await loadContractEvents(fixture.contractId));
      expect(compareProjectionToLive(folded, fixture.live)).toEqual([]);

      // And the rebuilt cached row also equals the live chain read.
      const { rows } = await pool.query(`SELECT * FROM commitments WHERE contract_id = $1`, [fixture.contractId]);
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      const fromRow = foldCommitment(fixture.contractId, await loadContractEvents(fixture.contractId));
      fromRow.buyerAddress = row.buyer_address;
      fromRow.cooperativeAddress = row.cooperative_address;
      fromRow.warehouseAddress = row.warehouse_address;
      fromRow.tokenAddress = row.token_address;
      fromRow.totalAmount = row.total_amount;
      fromRow.advance1Bps = row.advance1_bps;
      fromRow.advance2Bps = row.advance2_bps;
      fromRow.claimWindowSecs = row.claim_window_secs;
      fromRow.contractedQuantity = Number(row.contracted_quantity);
      fromRow.status = row.status;
      expect(compareProjectionToLive(fromRow, fixture.live)).toEqual([]);
      expect(row).toMatchObject({
        buyer_address: fixture.live.buyer,
        cooperative_address: fixture.live.cooperative,
        warehouse_address: fixture.live.warehouse_operator,
        token_address: fixture.live.token,
        total_amount: fixture.live.total_amount.toString(),
        status: fixture.live.status,
        contracted_quantity: String(fixture.live.contracted_quantity),
      });
    }
  });

  it("reports a diff when the projection disagrees with a live read", () => {
    const folded = foldCommitment("C-FAKE", [
      {
        eventId: "e1",
        contractId: "C-FAKE",
        ledger: 1,
        txHash: "tx1",
        eventIndex: 0,
        topic: ["commitment_initialized"],
        eventName: "commitment_initialized",
        body: {
          buyer: "GBUYER",
          cooperative: "GCOOP",
          warehouse_operator: "GWH",
          token: "CTOKEN",
          total_amount: "100",
          advance1_bps: 1500,
          advance2_bps: 2000,
          claim_window_secs: "3600",
          contracted_quantity: 10,
        },
      },
      {
        eventId: "e2",
        contractId: "C-FAKE",
        ledger: 2,
        txHash: "tx2",
        eventIndex: 0,
        topic: ["status_changed", ["Draft"], ["Locked"]],
        eventName: "status_changed",
        body: {},
      },
    ]);
    const live = liveCommitment({
      buyer: "GBUYER",
      cooperative: "GCOOP",
      warehouse: "GWH",
      token: "CTOKEN",
      totalAmount: "100",
      advance1Bps: 1500,
      advance2Bps: 2000,
      claimWindowSecs: "3600",
      contractedQuantity: 10,
      status: "Settled",
    });
    expect(compareProjectionToLive(folded, live)).toEqual([
      { field: "status", projected: "Locked", live: "Settled" },
    ]);
  });
});
