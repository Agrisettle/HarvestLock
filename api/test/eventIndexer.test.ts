import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { nativeToScVal, xdr, type rpc } from "@stellar/stellar-sdk";
import { buildServer } from "../src/server.js";
import { pool } from "../src/db/pool.js";
import {
  addContract,
  getCursor,
  ingestContract,
  rpcEventSource,
  runIndexerRound,
  updateIngestStatus,
} from "../src/eventIndexer.js";

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildServer();
});

afterAll(async () => {
  await app.close();
});

const createdContracts: string[] = [];

beforeEach(() => {
  createdContracts.length = 0;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const id of createdContracts) {
    await pool.query(`DELETE FROM contract_events WHERE contract_id = $1`, [id]);
    await pool.query(`DELETE FROM indexer_gaps WHERE contract_id = $1`, [id]);
    await pool.query(`DELETE FROM indexer_cursors WHERE contract_id = $1`, [id]);
    await pool.query(`DELETE FROM indexer_contracts WHERE contract_id = $1`, [id]);
  }
});

function fakeContractId() {
  return `C${randomBytes(16).toString("hex").toUpperCase()}`;
}

function statusEvent(contractId: string, ledger: number, eventIndex: number, from: string, to: string, txHash: string) {
  return {
    id: `${String(ledger).padStart(10, "0")}-${String(eventIndex).padStart(4, "0")}`,
    ledger,
    ledgerClosedAt: new Date(1_700_000_000_000 + ledger * 1000).toISOString(),
    txHash,
    contractId,
    eventIndex,
    topic: [
      nativeToScVal("status_changed", { type: "symbol" }),
      nativeToScVal(from, { type: "symbol" }),
      nativeToScVal(to, { type: "symbol" }),
    ],
    value: xdr.ScVal.scvMap([]),
  };
}

interface FakeRpcOptions {
  health: { latestLedger: number; oldestLedger: number };
  contractId: string;
  events: ReturnType<typeof statusEvent>[];
  failCursor?: string;
  limit: number;
}

function makeFakeRpc(options: FakeRpcOptions) {
  const calls: Array<{ contractId: string; cursor?: string; startLedger?: number }> = [];
  let failed = false;
  const rpc = {
    async getHealth() {
      return options.health;
    },
    async getEvents(request: {
      filters: Array<{ type: "contract"; contractIds: string[] }>;
      cursor?: string;
      startLedger?: number;
      limit?: number;
    }) {
      const contractId = request.filters[0]?.contractIds[0] ?? "";
      calls.push({ contractId, cursor: request.cursor, startLedger: request.startLedger });
      if (contractId !== options.contractId) {
        return { events: [], cursor: request.cursor ?? null, latestLedger: options.health.latestLedger };
      }
      if (request.cursor === undefined) {
        const page = options.events.slice(0, options.limit);
        return { events: page, cursor: "c1", latestLedger: options.health.latestLedger };
      }
      if (request.cursor === options.failCursor && !failed) {
        failed = true;
        throw new Error("fake RPC restart: connection dropped");
      }
      if (request.cursor === "c1") {
        // Slightly overlapping page: event 2 is sent twice to prove
        // idempotency on (tx_hash, event_index).
        return {
          events: options.events.slice(1, 1 + options.limit),
          cursor: "c2",
          latestLedger: options.health.latestLedger,
        };
      }
      return { events: [], cursor: "c2", latestLedger: options.health.latestLedger };
    },
  };
  return { rpc: rpc as unknown as rpc.Server, calls };
}

describe("contract event indexer (#539)", () => {
  it("survives a restart without gaps or duplicates and exposes lag on /health", async () => {
    const contractId = fakeContractId();
    createdContracts.push(contractId);
    await addContract(contractId, "escrow");

    const events = [
      statusEvent(contractId, 5, 1, "Draft", "Locked", `${contractId}-tx1`),
      statusEvent(contractId, 8, 2, "Locked", "ReadyForDelivery", `${contractId}-tx2`),
      statusEvent(contractId, 12, 3, "ReadyForDelivery", "Delivered", `${contractId}-tx3`),
    ];
    const { rpc: fakeRpc, calls } = makeFakeRpc({
      health: { latestLedger: 25, oldestLedger: 1 },
      contractId,
      events,
      failCursor: "c1",
      limit: 2,
    });
    const source = rpcEventSource(fakeRpc);

    // First run reads page 1, commits the cursor, then the fake RPC fails.
    await expect(
      ingestContract(source, { id: contractId, kind: "escrow" }, { limit: 2 }),
    ).rejects.toThrow(/restart/);

    const afterCrash = await pool.query(
      `SELECT ledger, tx_hash, event_index, event_name FROM contract_events WHERE contract_id = $1 ORDER BY ledger, event_index`,
      [contractId],
    );
    expect(afterCrash.rows.map((r) => Number(r.ledger))).toEqual([5, 8]);
    expect((await getCursor(contractId))?.cursor).toBe("c1");

    // Second run resumes from the durable cursor; the overlapping event is
    // ignored and the last event is appended once.
    const resumed = await ingestContract(source, { id: contractId, kind: "escrow" }, { limit: 2 });
    expect(resumed.inserted).toBe(1);
    expect(resumed.unchanged).toBe(1);
    expect(resumed.pages).toBe(2);

    const rows = await pool.query(
      `SELECT ledger, tx_hash, event_index, event_name, decoded_body FROM contract_events WHERE contract_id = $1 ORDER BY ledger, event_index`,
      [contractId],
    );
    expect(rows.rows).toHaveLength(3);
    expect(rows.rows.map((r) => Number(r.ledger))).toEqual([5, 8, 12]);
    expect(rows.rows.map((r) => r.event_name)).toEqual([
      "status_changed",
      "status_changed",
      "status_changed",
    ]);
    expect((await getCursor(contractId))?.cursor).toBe("c2");
    // No gap was recorded: the cursor never fell behind the RPC's retention window.
    const gaps = await pool.query(`SELECT * FROM indexer_gaps WHERE contract_id = $1`, [contractId]);
    expect(gaps.rowCount).toBe(0);

    // Re-reading from the end is a no-op (no duplicates).
    const noop = await ingestContract(source, { id: contractId, kind: "escrow" }, { limit: 2 });
    expect(noop.inserted).toBe(0);
    expect(noop.updated).toBe(0);
    const count = await pool.query(`SELECT count(*)::int AS n FROM contract_events WHERE contract_id = $1`, [contractId]);
    expect(count.rows[0].n).toBe(3);
    expect(calls.some((c) => c.contractId === contractId && c.startLedger === 1)).toBe(true);

    // A full round records the status row used by /health.
    await runIndexerRound(source, { limit: 2 });
    const healthRes = await app.inject({ method: "GET", url: "/health" });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json().checks.events).toMatchObject({ lagLedgers: 0, status: "ok" });

    // Simulate falling behind: expose the lag in ledgers on /health.
    await updateIngestStatus({ lastIndexedLedger: 20, latestLedger: 40, lastError: null });
    const previousThreshold = process.env.EVENT_INGEST_MAX_LAG_LEDGERS;
    process.env.EVENT_INGEST_MAX_LAG_LEDGERS = "10";
    try {
      const lagging = await app.inject({ method: "GET", url: "/health" });
      expect(lagging.json().checks.events).toMatchObject({
        status: "lagging",
        lagLedgers: 20,
        lastIndexedLedger: 20,
        latestLedger: 40,
      });
    } finally {
      if (previousThreshold === undefined) delete process.env.EVENT_INGEST_MAX_LAG_LEDGERS;
      else process.env.EVENT_INGEST_MAX_LAG_LEDGERS = previousThreshold;
      await pool.query(`DELETE FROM event_ingest_status WHERE id = 1`);
    }
  });

  it("records a gap when the RPC no longer retains the ledgers after the cursor", async () => {
    const contractId = fakeContractId();
    createdContracts.push(contractId);
    await addContract(contractId, "escrow");
    await pool.query(
      `INSERT INTO indexer_cursors (contract_id, last_ledger, cursor) VALUES ($1, 5, 'old-cursor')`,
      [contractId],
    );
    const events = [statusEvent(contractId, 20, 1, "Draft", "Locked", `${contractId}-tx20`)];
    const { rpc: fakeRpc } = makeFakeRpc({
      health: { latestLedger: 25, oldestLedger: 10 },
      contractId,
      events,
      limit: 10,
    });
    const result = await ingestContract(rpcEventSource(fakeRpc), { id: contractId, kind: "escrow" }, { limit: 10 });
    expect(result.gap).toEqual({ from: 6, to: 9 });
    const gaps = await pool.query(`SELECT from_ledger, to_ledger FROM indexer_gaps WHERE contract_id = $1`, [contractId]);
    expect(gaps.rows).toEqual([{ from_ledger: "6", to_ledger: "9" }]);
    const rows = await pool.query(`SELECT ledger FROM contract_events WHERE contract_id = $1`, [contractId]);
    expect(rows.rows.map((r) => Number(r.ledger))).toEqual([20]);
  });
});
