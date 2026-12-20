import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { FastifyOtelInstrumentation } from "@fastify/otel";
import { Account, Keypair, Networks, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import type { FastifyInstance } from "fastify";
import { currentTraceIds, hostOf, tracingEnabled, withSpan } from "../src/telemetry.js";
import { RpcProviderPool } from "../src/stellar/rpc.js";
import { withRetry } from "../src/stellar/retry.js";
import { submitSignedTransaction } from "../src/stellar/tx.js";
import { buildServer } from "../src/server.js";

/**
 * Issue #587. The SDK is set up here the way src/instrument.ts does it,
 * but with an in-memory exporter, so each test can read the spans a code
 * path produced. RPC is faked at the rpc.Server boundary: no network.
 */

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
const contextManager = new AsyncLocalStorageContextManager();
const fastifyOtel = new FastifyOtelInstrumentation({ registerOnInitialization: true });

beforeAll(() => {
  context.setGlobalContextManager(contextManager.enable());
  trace.setGlobalTracerProvider(provider);
  fastifyOtel.setTracerProvider(provider);
  fastifyOtel.enable();
});

afterAll(async () => {
  fastifyOtel.disable();
  await provider.shutdown();
  trace.disable();
  context.disable();
});

beforeEach(() => exporter.reset());
afterEach(() => vi.restoreAllMocks());

const spans = () => exporter.getFinishedSpans();
const byName = (name: string) => spans().filter((s) => s.name === name);
const one = (name: string) => {
  const found = byName(name);
  expect(found, `spans named ${name}: ${spans().map((s) => s.name).join(", ")}`).toHaveLength(1);
  return found[0]!;
};
const parentOf = (s: ReadableSpan) => s.parentSpanContext?.spanId;

function signedXdr(): string {
  const kp = Keypair.random();
  const tx = new TransactionBuilder(new Account(kp.publicKey(), "1"), { fee: "100", networkPassphrase: process.env.STELLAR_NETWORK_PASSPHRASE ?? Networks.TESTNET })
    .addOperation(Operation.bumpSequence({ bumpTo: "2" }))
    .setTimeout(60)
    .build();
  tx.sign(kp);
  return tx.toXDR();
}

describe("tracing (issue #587)", () => {
  it("traces a submit as one tree: submit → send, and poll → each getTransaction", async () => {
    vi.spyOn(rpc.Server.prototype, "sendTransaction").mockResolvedValue({ status: "PENDING", hash: "ab".repeat(32) } as never);
    vi.spyOn(rpc.Server.prototype, "getTransaction")
      .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.NOT_FOUND } as never)
      .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.SUCCESS, returnValue: undefined } as never);

    const result = await submitSignedTransaction(signedXdr());
    expect(result.status).toBe("SUCCESS");

    const submit = one("stellar.submit");
    expect(submit.attributes).toMatchObject({ "stellar.tx.hash": "ab".repeat(32), "stellar.tx.status": "SUCCESS" });
    const send = one("stellar.rpc sendTransaction");
    const poll = one("stellar.poll");
    expect(parentOf(send)).toBe(submit.spanContext().spanId);
    expect(parentOf(poll)).toBe(submit.spanContext().spanId);
    expect(poll.attributes["stellar.poll.attempts"]).toBe(2);
    const gets = byName("stellar.rpc getTransaction");
    expect(gets).toHaveLength(2);
    for (const g of gets) expect(parentOf(g)).toBe(poll.spanContext().spanId);
    expect(send.attributes).toMatchObject({ "rpc.system": "jsonrpc", "rpc.method": "sendTransaction" });
    expect(typeof send.attributes["server.address"]).toBe("string");
    expect(new Set(spans().map((s) => s.spanContext().traceId)).size).toBe(1);
  });

  it("records RPC failover on the span: which provider failed, and which answered", async () => {
    const failing = { getLatestLedger: vi.fn().mockRejectedValue(new Error("503 from provider")) } as unknown as rpc.Server;
    const healthy = { getLatestLedger: vi.fn().mockResolvedValue({ sequence: 7 }) } as unknown as rpc.Server;
    const pool = new RpcProviderPool(["https://rpc-a.example/secret-key", "https://rpc-b.example"], (url) => (url.includes("rpc-a") ? failing : healthy));
    const server = pool.createProxyServer();
    await expect(server.getLatestLedger()).resolves.toEqual({ sequence: 7 });

    const span = one("stellar.rpc getLatestLedger");
    expect(span.attributes["server.address"]).toBe("rpc-b.example");
    expect(span.events.map((e) => [e.name, e.attributes?.["server.address"], e.attributes?.["error.message"]])).toEqual([
      ["rpc.provider_failed", "rpc-a.example", "503 from provider"],
    ]);
    // The provider URL's path (where a key may live) never reaches the trace.
    expect(JSON.stringify(spans().map((s) => [s.attributes, s.events]))).not.toContain("secret-key");
  });

  it("records each retry as an event on the active span", async () => {
    let calls = 0;
    await withSpan("unit", {}, () =>
      withRetry(
        async () => {
          if (++calls < 3) throw new Error(`blip ${calls}`);
          return "ok";
        },
        { baseDelayMs: 1 },
      ),
    );
    expect(one("unit").events.map((e) => [e.name, e.attributes?.["retry.attempt"], e.attributes?.["error.message"]])).toEqual([
      ["retry", 1, "blip 1"],
      ["retry", 2, "blip 2"],
    ]);
  });

  it("marks a span failed when its work throws, and rethrows unchanged", async () => {
    const err = new Error("simulation failed");
    await expect(withSpan("failing", {}, async () => Promise.reject(err))).rejects.toBe(err);
    const span = one("failing");
    expect(span.status).toMatchObject({ code: 2, message: "simulation failed" });
    expect(span.events[0]?.name).toBe("exception");
  });

  describe("HTTP", () => {
    let app: FastifyInstance;
    beforeAll(async () => {
      app = await buildServer();
    });
    afterAll(async () => {
      await app.close();
    });

    it("puts the request's trace id in the error body and the x-trace-id header", async () => {
      const res = await app.inject({ method: "GET", url: "/v1/commitments/not-a-contract/oracle-config" });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      const traceId = res.headers["x-trace-id"];
      expect(traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(res.json().traceId).toBe(traceId);
      // …and it is the trace Fastify's request span belongs to.
      expect(spans().some((s) => s.spanContext().traceId === traceId)).toBe(true);
    });
  });

  it("is off unless an exporter is configured", () => {
    expect(tracingEnabled({})).toBe(false);
    expect(tracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" })).toBe(true);
    expect(tracingEnabled({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector:4318/v1/traces" })).toBe(true);
    expect(tracingEnabled({ OTEL_TRACES_EXPORTER: "console" })).toBe(true);
    expect(tracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://x", OTEL_SDK_DISABLED: "true" })).toBe(false);
    expect(tracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://x", OTEL_TRACES_EXPORTER: "none" })).toBe(false);
  });

  it("has no trace ids outside a span, and keeps only an RPC URL's host", () => {
    expect(currentTraceIds()).toBeNull();
    expect(hostOf("https://user:pw@rpc.example.org:8443/v1/KEY?apikey=1")).toBe("rpc.example.org:8443");
    expect(hostOf("not a url")).toBe("invalid-url");
  });
});
