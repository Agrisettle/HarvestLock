import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { FastifyInstance } from "fastify";

vi.mock("../src/db/pool.js", () => ({
  pool: {
    query: vi.fn().mockResolvedValue({ rows: [] }),
    end: vi.fn().mockResolvedValue(undefined),
  },
}));

import { buildServer } from "../src/server.js";

describe("Public API v1 versioning & deprecation", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    process.env.STELLAR_RPC_URL ??= "https://soroban-testnet.stellar.org";
    process.env.STELLAR_NETWORK_PASSPHRASE ??= "Test SDF Network ; September 2015";
    app = await buildServer();
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app.close();
  });

  it("pins /v1/kyb/config response shape", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/kyb/config" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual(
      expect.objectContaining({
        enforcement: expect.any(String),
        trustedAnchors: expect.any(Array),
        validityDays: expect.any(Number),
      }),
    );
  });

  it("pins /version response shape", async () => {
    const res = await app.inject({ method: "GET", url: "/version" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual(
      expect.objectContaining({
        commitSha: expect.any(String),
        buildTimestamp: expect.any(String),
      }),
    );
  });

  it("redirects legacy unversioned paths to /v1 with Deprecation and Sunset headers", async () => {
    const res = await app.inject({ method: "GET", url: "/kyb/config" });
    expect(res.statusCode).toBe(308);
    expect(res.headers.location).toBe("/v1/kyb/config");
    expect(res.headers.deprecation).toBe("true");
    expect(res.headers.sunset).toBe("Wed, 30 Sep 2027 23:59:59 GMT");
    expect(res.headers.link).toBe('</v1/kyb/config>; rel="successor-version"');
  });

  it("preserves query string when redirecting legacy paths", async () => {
    const res = await app.inject({ method: "GET", url: "/commitments?limit=10&offset=0" });
    expect(res.statusCode).toBe(308);
    expect(res.headers.location).toBe("/v1/commitments?limit=10&offset=0");
    expect(res.headers.deprecation).toBe("true");
    expect(res.headers.sunset).toBeDefined();
  });
});
