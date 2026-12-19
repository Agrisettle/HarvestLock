import { describe, expect, it, vi } from "vitest";
import type { rpc } from "@stellar/stellar-sdk";

vi.hoisted(() => {
  process.env.STELLAR_RPC_URL ??= "https://soroban-testnet.stellar.org";
});

import { RpcProviderPool } from "./rpc.js";

function makeFakeServer(overrides: Record<string, unknown>): rpc.Server {
  return overrides as unknown as rpc.Server;
}

describe("RpcProviderPool", () => {
  it("fails over to a healthy provider on read when the primary fails", async () => {
    const failingGetLatestLedger = vi.fn().mockRejectedValue(new Error("503 Service Unavailable"));
    const healthyGetLatestLedger = vi.fn().mockResolvedValue({ sequence: 12345 });

    const servers: Record<string, rpc.Server> = {
      "https://rpc-1.example": makeFakeServer({ getLatestLedger: failingGetLatestLedger }),
      "https://rpc-2.example": makeFakeServer({ getLatestLedger: healthyGetLatestLedger }),
    };

    const pool = new RpcProviderPool(
      ["https://rpc-1.example", "https://rpc-2.example"],
      (url) => servers[url]!,
    );
    const proxy = pool.createProxyServer();

    const ledger = await proxy.getLatestLedger();
    expect(ledger).toEqual({ sequence: 12345 });
    expect(failingGetLatestLedger).toHaveBeenCalledTimes(1);
    expect(healthyGetLatestLedger).toHaveBeenCalledTimes(1);

    const metrics = pool.getMetrics();
    expect(metrics[0]).toMatchObject({
      url: "https://rpc-1.example",
      healthy: false,
      totalRequests: 1,
      totalErrors: 1,
    });
    expect(metrics[1]).toMatchObject({
      url: "https://rpc-2.example",
      healthy: true,
      totalRequests: 1,
      totalErrors: 0,
    });

    // Subsequent read should go directly to healthy rpc-2 without hitting rpc-1
    await proxy.getLatestLedger();
    expect(failingGetLatestLedger).toHaveBeenCalledTimes(1);
    expect(healthyGetLatestLedger).toHaveBeenCalledTimes(2);
  });

  it("sticks to one provider for sendTransaction without duplicate submissions", async () => {
    const send1 = vi.fn().mockRejectedValue(new Error("timeout"));
    const send2 = vi.fn().mockResolvedValue({ status: "PENDING", hash: "abc" });

    const servers: Record<string, rpc.Server> = {
      "https://rpc-1.example": makeFakeServer({ sendTransaction: send1 }),
      "https://rpc-2.example": makeFakeServer({ sendTransaction: send2 }),
    };

    const pool = new RpcProviderPool(
      ["https://rpc-1.example", "https://rpc-2.example"],
      (url) => servers[url]!,
    );
    const proxy = pool.createProxyServer();

    await expect(proxy.sendTransaction({} as never)).rejects.toThrow("timeout");
    expect(send1).toHaveBeenCalledTimes(1);
    expect(send2).not.toHaveBeenCalled();
  });

  it("prefers the lowest-latency healthy provider", () => {
    const pool = new RpcProviderPool(
      ["https://rpc-slow.example", "https://rpc-fast.example"],
      () => makeFakeServer({}),
    );

    pool.recordSuccess("https://rpc-slow.example", 250);
    pool.recordSuccess("https://rpc-fast.example", 30);

    expect(pool.selectProvider().url).toBe("https://rpc-fast.example");
  });

  it("checks health across all providers and updates metrics", async () => {
    const servers: Record<string, rpc.Server> = {
      "https://rpc-1.example": makeFakeServer({
        getHealth: vi.fn().mockResolvedValue({ status: "healthy" }),
      }),
      "https://rpc-2.example": makeFakeServer({
        getHealth: vi.fn().mockRejectedValue(new Error("connection refused")),
      }),
    };

    const pool = new RpcProviderPool(
      ["https://rpc-1.example", "https://rpc-2.example"],
      (url) => servers[url]!,
    );

    const metrics = await pool.checkHealth();
    expect(metrics).toHaveLength(2);
    expect(metrics[0]!.healthy).toBe(true);
    expect(metrics[1]!.healthy).toBe(false);
    expect(metrics[1]!.lastError).toBe("connection refused");
  });
});
