import "dotenv/config";
import { describe, it, expect } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { xdr } from "@stellar/stellar-sdk";
import { pool } from "../src/db/pool.js";
import type { Commitment } from "../src/stellar/client.js";
import {
  recordObservedEvent,
  recordRpcEvent,
  recordSnapshotEvent,
  listEventsForContract,
  listEventsAfter,
  latestEventId,
} from "../src/events/store.js";
import { backfillContract } from "../src/events/backfill.js";
import { fetchContractRpcEvents, decodeRpcEvent } from "../src/events/indexer.js";

/**
 * Issues #541/#543 substrate: the commitment event log, the indexer
 * pull, and the backfill. Real local Postgres (same as
 * notifications.test.ts); contract ids are random per test. RPC
 * access is always faked — nothing here touches the network.
 */

function randomContractId(): string {
  return `CFAKE${Keypair.random().publicKey()}`;
}

function commitment(status: string, overrides: Partial<Commitment> = {}): Commitment {
  const addr = Keypair.random().publicKey();
  return {
    buyer: addr,
    cooperative: addr,
    warehouse_operator: addr,
    token: addr,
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

describe("recordObservedEvent", () => {
  it("records a witnessed transition exactly once, even under concurrent observations", async () => {
    const contractId = randomContractId();
    const c = commitment("Advance1Released");
    const results = await Promise.all(
      Array.from({ length: 6 }, () => recordObservedEvent({ contractId, previousStatus: "Locked", commitment: c })),
    );
    const inserted = results.filter(Boolean);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ eventType: "status_changed", source: "observed", statusFrom: "Locked", statusTo: "Advance1Released" });
    expect(inserted[0]!.buyerAddress).toBe(c.buyer);

    // Same status observed again: nothing new.
    expect(await recordObservedEvent({ contractId, previousStatus: "Advance1Released", commitment: c })).toBeNull();
    expect(await listEventsForContract(contractId)).toHaveLength(1);
  });

  it("records a first sighting (previousStatus null) and carries the snapshot payload", async () => {
    const contractId = randomContractId();
    const c = commitment("Locked", { advance1_deadline: 1_900_000_000n });
    const event = await recordObservedEvent({ contractId, previousStatus: null, commitment: c });
    expect(event).toMatchObject({ statusFrom: null, statusTo: "Locked" });
    expect(event!.payload).toMatchObject({ status: "Locked", advance1_deadline: "1900000000", buyer: c.buyer });
  });
});

describe("recordRpcEvent / recordSnapshotEvent", () => {
  it("dedupes RPC events by RPC id (re-indexing is a no-op)", async () => {
    const contractId = randomContractId();
    const input = {
      contractId,
      rpcEventId: "0000001234-0000000005",
      eventType: "status_changed",
      ledgerSequence: 1234,
      txHash: "a".repeat(64),
      occurredAt: new Date().toISOString(),
      payload: { topics: ["status_changed"] },
    };
    expect(await recordRpcEvent(input)).not.toBeNull();
    expect(await recordRpcEvent(input)).toBeNull();
    expect(await listEventsForContract(contractId)).toHaveLength(1);
  });

  it("inserts at most one snapshot per contract", async () => {
    const contractId = randomContractId();
    const c = commitment("Delivered");
    expect(await recordSnapshotEvent({ contractId, commitment: c })).not.toBeNull();
    expect(await recordSnapshotEvent({ contractId, commitment: c })).toBeNull();
    const events = await listEventsForContract(contractId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ eventType: "snapshot", source: "snapshot", statusTo: "Delivered" });
    expect((events[0]!.payload as { commitment: { status: string } }).commitment.status).toBe("Delivered");
  });

  it("listEventsAfter is a strict resume cursor over the global sequence", async () => {
    const contractId = randomContractId();
    await recordSnapshotEvent({ contractId, commitment: commitment("Locked") });
    await recordRpcEvent({
      contractId,
      rpcEventId: `r-${contractId}`,
      eventType: "contract_event",
      ledgerSequence: 7,
      txHash: null,
      occurredAt: new Date().toISOString(),
      payload: {},
    });
    const all = await listEventsAfter({ kind: "contract", contractId }, 0);
    expect(all).toHaveLength(2);
    expect(Number(all[1]!.id)).toBe(Number(all[0]!.id) + 1);
    const afterFirst = await listEventsAfter({ kind: "contract", contractId }, Number(all[0]!.id));
    expect(afterFirst.map((e) => e.id)).toEqual([all[1]!.id]);
    expect(await latestEventId({ kind: "contract", contractId })).toBe(Number(all[1]!.id));
  });
});

describe("indexer pull (fake RPC pages)", () => {
  it("walks cursor pages and stops on a short page", async () => {
    const pages = [
      {
        events: [
          { id: "e1", ledger: 10, ledgerClosedAt: "2026-01-01T00:00:00Z", txHash: "h1", topic: [xdr.ScVal.scvSymbol("status_changed")], value: xdr.ScVal.scvString("Locked") },
          { id: "e2", ledger: 11, ledgerClosedAt: "2026-01-01T00:01:00Z", txHash: "h2", topic: [xdr.ScVal.scvSymbol("status_changed")], value: xdr.ScVal.scvString("Advance1Released") },
        ],
        cursor: "c1",
      },
      {
        events: [
          { id: "e3", ledger: 12, ledgerClosedAt: "2026-01-01T00:02:00Z", txHash: "h3", topic: [], value: xdr.ScVal.scvBool(true) },
        ],
        cursor: "c2",
      },
    ];
    let calls = 0;
    const result = await fetchContractRpcEvents("CWHATEVER", {
      limit: 2,
      getPage: async () => pages[calls++]!,
    });
    expect(calls).toBe(2);
    expect(result.truncated).toBe(false);
    expect(result.events.map((e) => e.rpcEventId)).toEqual(["e1", "e2", "e3"]);
    expect(result.events[0]).toMatchObject({ eventType: "status_changed", ledgerSequence: 10, txHash: "h1" });
    expect(result.events[2]!.eventType).toBe("contract_event");
  });

  it("decodes an undecodable topic to the generic type instead of guessing", () => {
    const decoded = decodeRpcEvent({
      id: "x",
      ledger: 1,
      ledgerClosedAt: "2026-01-01T00:00:00Z",
      topic: [xdr.ScVal.scvU32(42)],
      value: xdr.ScVal.scvU32(7),
    });
    expect(decoded.eventType).toBe("contract_event");
    expect(decoded.payload.value).toBe(7);
  });
});

describe("backfillContract (#543)", () => {
  const fakeRpcEvent = (n: number) => ({
    rpcEventId: `rpc-${n}`,
    eventType: "status_changed",
    ledgerSequence: 100 + n,
    txHash: `tx${n}`,
    occurredAt: "2026-01-01T00:00:00Z",
    payload: { topics: ["status_changed"], value: "Locked" },
  });

  it("is idempotent: a second run inserts nothing and keeps one snapshot", async () => {
    const contractId = randomContractId();
    const deps = {
      fetchRpcEvents: async () => ({ events: [fakeRpcEvent(1), fakeRpcEvent(2)], truncated: false }),
      fetchView: async () => commitment("Delivered"),
    };

    const first = await backfillContract(contractId, deps, {});
    expect(first).toMatchObject({ rpcFetched: 2, rpcInserted: 2, snapshotInserted: true, status: "Delivered" });

    const second = await backfillContract(contractId, deps, {});
    expect(second).toMatchObject({ rpcInserted: 0, rpcAlreadyPresent: 2, snapshotInserted: false, snapshotAlreadyPresent: true });

    const events = await listEventsForContract(contractId);
    expect(events).toHaveLength(3);
    expect(events.filter((e) => e.eventType === "snapshot")).toHaveLength(1);
    expect(await pool.query(`SELECT 1 FROM commitment_events WHERE contract_id = $1 AND source = 'snapshot'`, [contractId]).then((r) => r.rowCount)).toBe(1);
  });

  it("dry-run reports the plan and writes nothing", async () => {
    const contractId = randomContractId();
    const deps = {
      fetchRpcEvents: async () => ({ events: [fakeRpcEvent(1)], truncated: false }),
      fetchView: async () => commitment("Locked"),
    };
    const dry = await backfillContract(contractId, deps, { dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, rpcInserted: 1, snapshotInserted: true });
    expect(await listEventsForContract(contractId)).toHaveLength(0);

    // And the real run right after still works from scratch.
    const real = await backfillContract(contractId, deps, {});
    expect(real.rpcInserted).toBe(1);
    expect(await listEventsForContract(contractId)).toHaveLength(2);
  });

  it("a contract with no RPC retention still gets its snapshot boundary", async () => {
    const contractId = randomContractId();
    const report = await backfillContract(
      contractId,
      {
        fetchRpcEvents: async () => ({ events: [], truncated: false }),
        fetchView: async () => commitment("Settled"),
      },
      {},
    );
    expect(report).toMatchObject({ rpcFetched: 0, snapshotInserted: true, status: "Settled" });
    const events = await listEventsForContract(contractId);
    expect(events.map((e) => e.eventType)).toEqual(["snapshot"]);
  });
});
