import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAuditLog, getAuditLog } from "../src/admin/audit.js";
import { registerAdminRoutes } from "../src/admin/routes.js";
import { registerFeatureFlagRoutes } from "../src/featureFlagRoutes.js";
import {
  DEFAULT_FEATURE_FLAGS,
  FeatureFlagSdk,
  InMemoryFeatureFlagStore,
  PostgresFeatureFlagStore,
  computeRolloutBucket,
  evaluateFlag,
  type QueryablePool,
} from "../src/featureFlags.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("Feature flags for staged rollout (#625)", () => {
  describe("default-off invariant for every new money-moving feature", () => {
    it("marks every built-in money-moving feature flag as default-off", async () => {
      const store = new InMemoryFeatureFlagStore();
      const sdk = new FeatureFlagSdk(store);

      const expectedMoneyMoving = [
        "rungs",
        "vouchers",
        "sdp_payouts",
        "yield",
        "receivables_marketplace",
        "pull_claims",
        "over_delivery_topup",
        "break_clause",
      ];

      for (const flagKey of expectedMoneyMoving) {
        const def = await store.getFlag(flagKey);
        expect(def, `missing default flag ${flagKey}`).not.toBeNull();
        expect(def!.moneyMoving).toBe(true);
        expect(def!.defaultEnabled).toBe(false);
        expect(def!.rolloutPct).toBe(0);

        const evaluation = await sdk.evaluate(flagKey, "coop-alpha");
        expect(evaluation.enabled).toBe(false);
        expect(evaluation.reason).toBe("default");
      }

      for (const def of DEFAULT_FEATURE_FLAGS) {
        if (def.moneyMoving) {
          expect(def.defaultEnabled).toBe(false);
        }
      }
    });

    it("enforces the default-off constraint at both code and SQL migration levels", async () => {
      const store = new InMemoryFeatureFlagStore();

      await expect(
        store.upsertFlag({
          flagKey: "sdp_payouts",
          moneyMoving: true,
          defaultEnabled: true,
        }),
      ).rejects.toThrow(/must remain default-off/i);

      // Defense-in-depth in pure evaluator even if a corrupt row is passed
      const corruptEval = evaluateFlag(
        {
          flagKey: "yield",
          description: "Yield",
          moneyMoving: true,
          defaultEnabled: true,
          rolloutPct: 0,
          updatedBy: null,
          updatedAt: new Date().toISOString(),
        },
        null,
        "coop-1",
      );
      expect(corruptEval.enabled).toBe(false);

      const migrationSql = readFileSync(
        join(__dirname, "../src/db/migrations/022_feature_flags.sql"),
        "utf8",
      );
      expect(migrationSql).toContain("CHECK (NOT money_moving OR default_enabled = false)");
    });
  });

  describe("evaluation precedence & deterministic percentage rollout", () => {
    it("fails closed for unknown flags and honors per-organisation overrides over rollout and default", async () => {
      const store = new InMemoryFeatureFlagStore();
      const sdk = new FeatureFlagSdk(store);

      const unknown = await sdk.evaluate("non_existent_flag", "coop-1");
      expect(unknown.enabled).toBe(false);
      expect(unknown.reason).toBe("unknown_flag");

      // Roll out rungs to 100% globally, then explicitly opt out coop-optout
      await store.upsertFlag({ flagKey: "rungs", rolloutPct: 100, updatedBy: "op-1" });
      await store.setOrgOverride("rungs", "coop-optout", false, "op-1");

      const allowed = await sdk.evaluate("rungs", "coop-pilot");
      expect(allowed.enabled).toBe(true);
      expect(allowed.reason).toBe("rollout_pct");

      const optedOut = await sdk.evaluate("rungs", "coop-optout");
      expect(optedOut.enabled).toBe(false);
      expect(optedOut.reason).toBe("org_override");

      // Opt-in a single cooperative while rolloutPct is 0
      await store.setOrgOverride("vouchers", "coop-pilot", true, "op-1");
      expect((await sdk.evaluate("vouchers", "coop-pilot")).enabled).toBe(true);
      expect((await sdk.evaluate("vouchers", "coop-other")).enabled).toBe(false);
    });

    it("hashes (flagKey, orgId) deterministically into 0..99 buckets", () => {
      const bucket1 = computeRolloutBucket("yield", "coop-kenya-01");
      const bucket2 = computeRolloutBucket("yield", "coop-kenya-01");
      expect(bucket1).toBe(bucket2);
      expect(bucket1).toBeGreaterThanOrEqual(0);
      expect(bucket1).toBeLessThan(100);
    });
  });

  describe("PostgresFeatureFlagStore SQL queries", () => {
    it("reads, upserts, and manages org overrides with parameterized queries", async () => {
      const query = vi.fn();
      const db: QueryablePool = { query: query as unknown as QueryablePool["query"] };
      const pgStore = new PostgresFeatureFlagStore(db);

      query
        .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // getFlag inside upsertFlag
        .mockResolvedValueOnce({
          rows: [
            {
              flag_key: "rungs",
              description: "Rungs",
              money_moving: true,
              default_enabled: false,
              rollout_pct: 25,
              updated_by: "op-1",
              updated_at: "2026-12-20T00:00:00.000Z",
            },
          ],
          rowCount: 1,
        });

      const updated = await pgStore.upsertFlag({
        flagKey: "rungs",
        description: "Rungs",
        moneyMoving: true,
        rolloutPct: 25,
        updatedBy: "op-1",
      });
      expect(updated.rolloutPct).toBe(25);
      expect(updated.defaultEnabled).toBe(false);

      // setOrgOverride checks flag existence then upserts override
      query
        .mockResolvedValueOnce({
          rows: [
            {
              flag_key: "rungs",
              description: "Rungs",
              money_moving: true,
              default_enabled: false,
              rollout_pct: 25,
              updated_by: "op-1",
              updated_at: "2026-12-20T00:00:00.000Z",
            },
          ],
          rowCount: 1,
        })
        .mockResolvedValueOnce({
          rows: [
            {
              flag_key: "rungs",
              org_id: "coop-1",
              enabled: true,
              updated_by: "op-1",
              updated_at: "2026-12-20T00:01:00.000Z",
            },
          ],
          rowCount: 1,
        });

      const ov = await pgStore.setOrgOverride("rungs", "coop-1", true, "op-1");
      expect(ov.enabled).toBe(true);
      expect(ov.orgId).toBe("coop-1");
    });
  });

  describe("API SDK guard, public evaluation routes, and audited admin endpoints", () => {
    let app: FastifyInstance;
    let store: InMemoryFeatureFlagStore;
    const adminToken = "flags-admin-secret";

    beforeAll(async () => {
      process.env.ADMIN_API_TOKEN = adminToken;
      store = new InMemoryFeatureFlagStore();
      const sdk = new FeatureFlagSdk(store);

      app = Fastify();
      registerFeatureFlagRoutes(app, store);
      registerAdminRoutes(app, { featureFlagStore: store });
      app.get("/gated-sdp", { preHandler: sdk.requireFlag("sdp_payouts") }, async () => ({
        ok: true,
      }));
      await app.ready();
    });

    afterAll(async () => {
      await app.close();
    });

    beforeEach(() => {
      store.reset();
      clearAuditLog();
    });

    it("gates routes via requireFlag and unlocks only targeted organisations", async () => {
      const blocked = await app.inject({
        method: "GET",
        url: "/gated-sdp",
        headers: { "x-org-id": "coop-alpha" },
      });
      expect(blocked.statusCode).toBe(403);
      expect(blocked.json().error).toBe("FEATURE_DISABLED");

      // Auditor cannot toggle flags
      const forbidden = await app.inject({
        method: "PUT",
        url: "/admin/feature-flags/sdp_payouts/orgs/coop-alpha",
        headers: { "x-admin-token": adminToken, "x-admin-role": "auditor" },
        payload: { enabled: true },
      });
      expect(forbidden.statusCode).toBe(403);

      // Operator enables sdp_payouts for coop-alpha only (audited)
      const enable = await app.inject({
        method: "PUT",
        url: "/admin/feature-flags/sdp_payouts/orgs/coop-alpha",
        headers: {
          "x-admin-token": adminToken,
          "x-admin-role": "operator",
          "x-admin-actor": "op-flags",
        },
        payload: { enabled: true },
      });
      expect(enable.statusCode).toBe(200);
      expect(enable.json().auditId).toEqual(expect.any(String));

      const allowed = await app.inject({
        method: "GET",
        url: "/gated-sdp",
        headers: { "x-org-id": "coop-alpha" },
      });
      expect(allowed.statusCode).toBe(200);

      const stillBlocked = await app.inject({
        method: "GET",
        url: "/gated-sdp",
        headers: { "x-org-id": "coop-beta" },
      });
      expect(stillBlocked.statusCode).toBe(403);

      // Public evaluation endpoint returns per-org evaluated flags
      const evalRes = await app.inject({
        method: "GET",
        url: "/feature-flags?orgId=coop-alpha",
      });
      expect(evalRes.statusCode).toBe(200);
      expect(evalRes.json().flags.sdp_payouts.enabled).toBe(true);
      expect(evalRes.json().flags.yield.enabled).toBe(false);

      // Rejects turning defaultEnabled=true on money-moving flag via admin API
      const unsafe = await app.inject({
        method: "PUT",
        url: "/admin/feature-flags/yield",
        headers: { "x-admin-token": adminToken, "x-admin-role": "operator" },
        payload: { defaultEnabled: true },
      });
      expect(unsafe.statusCode).toBe(400);
      expect(unsafe.json().error).toMatch(/default-off/i);

      // Audit log captured the org override mutation
      expect(getAuditLog().some((e) => e.action === "set_feature_flag_org_override")).toBe(true);
    });
  });
});
