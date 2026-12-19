import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import Fastify from "fastify";
import { registerAdminRoutes } from "../src/admin/routes.js";
import { clearAuditLog, getAuditLog } from "../src/admin/audit.js";

describe("Operator admin console", () => {
  let app: FastifyInstance;
  const adminToken = "test-admin-secret";

  beforeAll(async () => {
    process.env.ADMIN_API_TOKEN = adminToken;
    app = Fastify();
    registerAdminRoutes(app);
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    clearAuditLog();
  });

  it("rejects unauthenticated requests with 401", async () => {
    const res = await app.inject({ method: "GET", url: "/admin/parties" });
    expect(res.statusCode).toBe(401);
  });

  it("enforces role-based access: auditor can read views but cannot mutate", async () => {
    for (const view of ["parties", "commitments", "jobs", "webhooks", "reconciliation", "appeals"]) {
      const res = await app.inject({
        method: "GET",
        url: `/admin/${view}`,
        headers: { "x-admin-token": adminToken, "x-admin-role": "auditor" },
      });
      expect(res.statusCode, `GET /admin/${view}`).toBe(200);
    }

    const mutateRes = await app.inject({
      method: "POST",
      url: "/admin/parties/GABC/approve-kyb",
      headers: { "x-admin-token": adminToken, "x-admin-role": "auditor" },
    });
    expect(mutateRes.statusCode).toBe(403);
    expect(getAuditLog()).toHaveLength(0);
  });

  it("records an audit entry for every mutating admin action", async () => {
    const headers = {
      "x-admin-token": adminToken,
      "x-admin-role": "operator",
      "x-admin-actor": "op-alice",
    };

    const actions = [
      { method: "POST" as const, url: "/admin/parties/GPARTY1/approve-kyb", payload: { notes: "verified" }, action: "approve_kyb" },
      { method: "POST" as const, url: "/admin/commitments/C1/proposals/P1/resolve", payload: { resolution: "force" }, action: "resolve_stuck_proposal" },
      { method: "POST" as const, url: "/admin/webhooks/WH1/replay", payload: {}, action: "replay_webhook" },
      { method: "POST" as const, url: "/admin/appeals/AP1/resolve", payload: { decision: "upheld" }, action: "resolve_appeal" },
    ];

    for (const item of actions) {
      const res = await app.inject({
        method: item.method,
        url: item.url,
        headers,
        payload: item.payload,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().auditId).toEqual(expect.any(String));
    }

    const logRes = await app.inject({
      method: "GET",
      url: "/admin/audit-log",
      headers,
    });
    expect(logRes.statusCode).toBe(200);
    const entries = logRes.json().items;
    expect(entries).toHaveLength(actions.length);
    expect(entries.map((e: { action: string }) => e.action)).toEqual(actions.map((a) => a.action));
    for (const entry of entries) {
      expect(entry.actorId).toBe("op-alice");
      expect(entry.actorRole).toBe("operator");
      expect(entry.timestamp).toEqual(expect.any(String));
    }
  });
});
