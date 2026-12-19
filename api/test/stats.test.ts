import { describe, it, expect, vi } from "vitest";
import { Networks } from "@stellar/stellar-sdk";
import type { Commitment } from "../src/stellar/client.js";
import {
  computeImpactStats,
  cooperativeAmount,
  createStatsCache,
  median,
  readChainStates,
  statsNetwork,
  type ImpactStats,
  type StatsCommitmentRow,
} from "../src/stats.js";

/**
 * Issue #577. Network-free: the stats math is pure, and the route is
 * exercised with an injected loader, so neither Postgres nor RPC is
 * touched.
 */

const USDC = "CUSDC";
const XLM = "CXLM";

function chainState(overrides: Partial<Commitment> = {}): Commitment {
  return {
    status: "Locked",
    total_amount: 1_000_000_000n,
    advance1_bps: 1_500,
    advance2_bps: 2_000,
    advance1_claimed: false,
    advance2_claimed: false,
    settlement_bps: 0,
    fx_resolved: false,
    fx_adjusted_total: 0n,
    ...overrides,
  } as Commitment;
}

function row(contract_id: string, total: string, token = USDC): StatsCommitmentRow {
  return { contract_id, token_address: token, total_amount: total, status: "Locked" };
}

describe("cooperativeAmount", () => {
  it("counts claimed advances before settlement", () => {
    expect(cooperativeAmount(chainState())).toBe(0n);
    expect(cooperativeAmount(chainState({ advance1_claimed: true }))).toBe(150_000_000n);
    expect(cooperativeAmount(chainState({ advance1_claimed: true, advance2_claimed: true }))).toBe(350_000_000n);
  });

  it("uses the settlement figure once settled, without adding advances again", () => {
    const settled = chainState({ status: "Settled", settlement_bps: 9_000, advance1_claimed: true, advance2_claimed: true });
    expect(cooperativeAmount(settled)).toBe(900_000_000n);
  });

  it("uses fx_adjusted_total when the FX conversion ran", () => {
    expect(cooperativeAmount(chainState({ status: "Settled", fx_resolved: true, fx_adjusted_total: 6_670_000_000n }))).toBe(
      6_670_000_000n,
    );
  });
});

describe("median", () => {
  it("handles odd, even, empty and junk input", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
    expect(median([Number.NaN, -1])).toBeNull();
  });
});

describe("statsNetwork", () => {
  it("names the network from the passphrase", () => {
    expect(statsNetwork(Networks.TESTNET)).toBe("testnet");
    expect(statsNetwork(Networks.PUBLIC)).toBe("mainnet");
    expect(statsNetwork("Standalone Network ; February 2017")).toBe("other");
  });
});

describe("computeImpactStats", () => {
  const now = new Date("2027-01-01T00:00:00Z");

  it("counts by status, sums per token (sorted by token) and never adds tokens together", () => {
    const rows = [row("A", "1000000000"), row("B", "2000000000"), row("C", "500000000", XLM), row("D", "700000000")];
    const chain = new Map<string, Commitment | null>([
      ["A", chainState({ advance1_claimed: true })],
      ["B", chainState({ status: "Settled", total_amount: 2_000_000_000n, settlement_bps: 10_000 })],
      ["C", chainState({ status: "Cancelled", total_amount: 500_000_000n })],
      ["D", null],
    ]);
    const stats = computeImpactStats({ rows, chain, payoutDurationsSecs: [3600, 7200, 10800], network: "testnet", now });

    expect(stats.network).toBe("testnet");
    expect(stats.generatedAt).toBe("2027-01-01T00:00:00.000Z");
    expect(stats.commitments).toEqual({ total: 4, active: 1, settled: 1, ended: 1, unreadable: 1 });
    expect(stats.volume).toEqual([
      { token: USDC, committed: "3700000000", settled: "2000000000", paidToCooperatives: "2150000000" },
      { token: XLM, committed: "500000000", settled: "0", paidToCooperatives: "0" },
    ]);
    expect(stats.paymentsToMembers).toBeNull();
    expect(stats.payout).toEqual({ medianSecs: 7200, sampleSize: 3 });
  });

  it("treats an unknown status as unreadable rather than guessing", () => {
    const stats = computeImpactStats({
      rows: [row("A", "100")],
      chain: new Map([["A", chainState({ status: "SomethingNew", advance1_claimed: true })]]),
      payoutDurationsSecs: [],
      network: "mainnet",
      now,
    });
    expect(stats.commitments.unreadable).toBe(1);
    expect(stats.volume[0]?.paidToCooperatives).toBe("0");
    expect(stats.payout).toEqual({ medianSecs: null, sampleSize: 0 });
  });

  it("returns empty figures when nothing is known yet", () => {
    const stats = computeImpactStats({ rows: [], chain: new Map(), payoutDurationsSecs: [], network: "testnet", now });
    expect(stats.commitments).toEqual({ total: 0, active: 0, settled: 0, ended: 0, unreadable: 0 });
    expect(stats.volume).toEqual([]);
  });
});

describe("readChainStates", () => {
  it("records a failed read as null and keeps going", async () => {
    const read = vi.fn(async (id: string) => {
      if (id === "bad") throw new Error("rpc down");
      return chainState();
    });
    const out = await readChainStates(["a", "bad", "c"], read, 2);
    expect(out.get("bad")).toBeNull();
    expect(out.get("a")).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(3);
  });
});

describe("createStatsCache", () => {
  const stats = (generatedAt: string) => ({ generatedAt }) as ImpactStats;

  it("recomputes only once the TTL has passed, sharing concurrent loads", async () => {
    let t = 0;
    const load = vi.fn().mockResolvedValueOnce(stats("first")).mockResolvedValueOnce(stats("second"));
    const get = createStatsCache(load, { ttlMs: 1000, now: () => t });

    const [a, b] = await Promise.all([get(), get()]);
    expect(a.generatedAt).toBe("first");
    expect(b.generatedAt).toBe("first");
    t = 999;
    expect((await get()).generatedAt).toBe("first");
    expect(load).toHaveBeenCalledTimes(1);
    t = 1000;
    expect((await get()).generatedAt).toBe("second");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps serving the last figures when a recompute fails, and retries next time", async () => {
    let t = 0;
    const load = vi
      .fn()
      .mockResolvedValueOnce(stats("first"))
      .mockRejectedValueOnce(new Error("db down"))
      .mockResolvedValueOnce(stats("third"));
    const get = createStatsCache(load, { ttlMs: 10, now: () => t });
    await get();
    t = 20;
    expect((await get()).generatedAt).toBe("first");
    expect((await get()).generatedAt).toBe("third");
  });

  it("throws when the very first computation fails", async () => {
    const get = createStatsCache(vi.fn().mockRejectedValue(new Error("db down")));
    await expect(get()).rejects.toThrow("db down");
  });
});

describe("GET /stats", () => {
  it("serves the loader's figures with a cache header, computing once", async () => {
    process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:1/unused";
    process.env.STELLAR_RPC_URL ??= "https://soroban-testnet.stellar.org";
    const { buildServer } = await import("../src/server.js");
    const fixture = computeImpactStats({
      rows: [row("A", "100")],
      chain: new Map([["A", chainState({ status: "Settled", total_amount: 100n, settlement_bps: 10_000 })]]),
      payoutDurationsSecs: [60],
      network: "testnet",
      now: new Date("2027-01-01T00:00:00Z"),
    });
    const statsLoader = vi.fn().mockResolvedValue(fixture);
    const app = await buildServer({ statsLoader });
    try {
      const first = await app.inject({ method: "GET", url: "/stats" });
      expect(first.statusCode).toBe(200);
      expect(first.headers["cache-control"]).toBe("public, max-age=3600");
      expect(first.json()).toEqual(fixture);
      await app.inject({ method: "GET", url: "/stats" });
      expect(statsLoader).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
