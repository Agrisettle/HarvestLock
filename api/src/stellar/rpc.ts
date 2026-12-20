import { rpc, Networks } from "@stellar/stellar-sdk";
import { ConfigurationError } from "../errors.js";
import { trace } from "@opentelemetry/api";
import { hostOf, spanEvent, withSpan } from "../telemetry.js";

export interface ProviderMetrics {
  url: string;
  healthy: boolean;
  latencyMs: number | null;
  consecutiveFailures: number;
  totalRequests: number;
  totalErrors: number;
  lastCheckedAt: number | null;
  lastError: string | null;
}

interface ProviderEntry {
  url: string;
  server: rpc.Server;
  healthy: boolean;
  latencyMs: number | null;
  consecutiveFailures: number;
  totalRequests: number;
  totalErrors: number;
  lastCheckedAt: number | null;
  lastError: string | null;
}

const READ_METHODS = new Set([
  "getAccount",
  "simulateTransaction",
  "getTransaction",
  "getTransactions",
  "getLatestLedger",
  "getEvents",
  "getLedgerEntries",
  "getHealth",
  "getContractData",
  "getContractWasmByContractId",
  "getContractWasmByHash",
  "getFeeStats",
  "getNetwork",
  "getVersionInfo",
]);

const SUBMIT_METHODS = new Set(["sendTransaction"]);

export class RpcProviderPool {
  private readonly providers: ProviderEntry[];
  private readonly failureThreshold: number;

  constructor(
    urls: string[],
    createServer: (url: string) => rpc.Server = (u) => new rpc.Server(u),
    opts: { failureThreshold?: number } = {},
  ) {
    if (urls.length === 0) {
      throw new ConfigurationError("STELLAR_RPC_URL is not set");
    }
    this.failureThreshold = opts.failureThreshold ?? 1;
    this.providers = urls.map((url) => ({
      url,
      server: createServer(url),
      healthy: true,
      latencyMs: null,
      consecutiveFailures: 0,
      totalRequests: 0,
      totalErrors: 0,
      lastCheckedAt: null,
      lastError: null,
    }));
  }

  /** Returns providers ordered by health (healthy first) then lowest latency. */
  private orderedProviders(): ProviderEntry[] {
    return [...this.providers].sort((a, b) => {
      if (a.healthy !== b.healthy) return a.healthy ? -1 : 1;
      if (a.consecutiveFailures !== b.consecutiveFailures) {
        return a.consecutiveFailures - b.consecutiveFailures;
      }
      const latA = a.latencyMs ?? 0;
      const latB = b.latencyMs ?? 0;
      return latA - latB;
    });
  }

  selectProvider(): ProviderEntry {
    const first = this.orderedProviders()[0];
    if (!first) {
      throw new Error("No RPC providers configured");
    }
    return first;
  }

  recordSuccess(url: string, latencyMs: number): void {
    const entry = this.providers.find((p) => p.url === url);
    if (!entry) return;
    entry.healthy = true;
    entry.consecutiveFailures = 0;
    entry.totalRequests += 1;
    entry.lastCheckedAt = Date.now();
    entry.lastError = null;
    entry.latencyMs =
      entry.latencyMs === null
        ? Math.round(latencyMs)
        : Math.round(0.3 * latencyMs + 0.7 * entry.latencyMs);
  }

  recordFailure(url: string, err: unknown): void {
    const entry = this.providers.find((p) => p.url === url);
    if (!entry) return;
    entry.consecutiveFailures += 1;
    entry.totalRequests += 1;
    entry.totalErrors += 1;
    entry.lastCheckedAt = Date.now();
    entry.lastError = err instanceof Error ? err.message : String(err);
    if (entry.consecutiveFailures >= this.failureThreshold) {
      entry.healthy = false;
    }
  }

  /**
   * Executes a read operation with health-based failover across providers.
   * Tries providers in order of health and latency until one succeeds.
   */
  async executeRead<T>(fn: (server: rpc.Server) => Promise<T>): Promise<T> {
    const candidates = this.orderedProviders();
    let lastError: unknown;
    for (const provider of candidates) {
      const start = Date.now();
      try {
        const result = await fn(provider.server);
        this.recordSuccess(provider.url, Date.now() - start);
        trace.getActiveSpan()?.setAttribute("server.address", hostOf(provider.url));
        return result;
      } catch (err) {
        lastError = err;
        this.recordFailure(provider.url, err);
        // Failover is visible on the trace: which provider failed, and why.
        spanEvent("rpc.provider_failed", { "server.address": hostOf(provider.url), "error.message": String((err as Error)?.message ?? err) });
      }
    }
    throw lastError;
  }

  /**
   * Executes a transaction submission against a single selected provider.
   * Never fails over to another provider mid-submission to prevent duplicate
   * submissions.
   */
  async executeSubmit<T>(fn: (server: rpc.Server) => Promise<T>): Promise<T> {
    const provider = this.selectProvider();
    const start = Date.now();
    trace.getActiveSpan()?.setAttribute("server.address", hostOf(provider.url));
    try {
      const result = await fn(provider.server);
      this.recordSuccess(provider.url, Date.now() - start);
      return result;
    } catch (err) {
      this.recordFailure(provider.url, err);
      throw err;
    }
  }

  /** Probes every provider's health endpoint and updates latency & health. */
  async checkHealth(): Promise<ProviderMetrics[]> {
    await Promise.all(
      this.providers.map(async (provider) => {
        const start = Date.now();
        try {
          await provider.server.getHealth();
          this.recordSuccess(provider.url, Date.now() - start);
        } catch (err) {
          this.recordFailure(provider.url, err);
        }
      }),
    );
    return this.getMetrics();
  }

  getMetrics(): ProviderMetrics[] {
    return this.providers.map((p) => ({
      url: p.url,
      healthy: p.healthy,
      latencyMs: p.latencyMs,
      consecutiveFailures: p.consecutiveFailures,
      totalRequests: p.totalRequests,
      totalErrors: p.totalErrors,
      lastCheckedAt: p.lastCheckedAt,
      lastError: p.lastError,
    }));
  }

  /**
   * Creates an rpc.Server-compatible proxy that routes read calls through
   * executeRead (with failover) and sendTransaction through executeSubmit
   * (single provider per transaction).
   */
  createProxyServer(): rpc.Server {
    const pool = this;
    const primary = this.providers[0]?.server;
    if (!primary) {
      throw new Error("No RPC providers configured");
    }
    return new Proxy(primary, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && READ_METHODS.has(prop)) {
          return (...args: unknown[]) =>
            withSpan(`stellar.rpc ${prop}`, { "rpc.system": "jsonrpc", "rpc.method": prop }, () => pool.executeRead((srv) => {
              const method = (srv as unknown as Record<string, ((...a: unknown[]) => Promise<unknown>) | undefined>)[prop];
              if (typeof method !== "function") {
                throw new Error(`RPC method ${prop} is not a function`);
              }
              return method.apply(srv, args);
            }));
        }
        if (typeof prop === "string" && SUBMIT_METHODS.has(prop)) {
          return (...args: unknown[]) =>
            withSpan(`stellar.rpc ${prop}`, { "rpc.system": "jsonrpc", "rpc.method": prop }, () => pool.executeSubmit((srv) => {
              const method = (srv as unknown as Record<string, ((...a: unknown[]) => Promise<unknown>) | undefined>)[prop];
              if (typeof method !== "function") {
                throw new Error(`RPC method ${prop} is not a function`);
              }
              return method.apply(srv, args);
            }));
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
}

export function parseRpcUrls(): string[] {
  const multi = process.env.STELLAR_RPC_URLS;
  if (multi && multi.trim().length > 0) {
    return multi
      .split(",")
      .map((u) => u.trim())
      .filter(Boolean);
  }
  const single = process.env.STELLAR_RPC_URL;
  if (single && single.trim().length > 0) {
    return [single.trim()];
  }
  return [];
}

const rpcUrls = parseRpcUrls();
if (rpcUrls.length === 0) {
  throw new ConfigurationError("STELLAR_RPC_URL is not set");
}

export const rpcPool = new RpcProviderPool(rpcUrls);
export const server = rpcPool.createProxyServer();

export const networkPassphrase = process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET;
