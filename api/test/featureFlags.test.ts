import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { registerAdminRoutes } from "../src/admin/routes.js";
import { clearAuditLog, getAuditLog } from "../src/admin/audit.js";
import {
  evaluateFeatureFlag,
  type FeatureFlag,
  type FeatureFlagStore,
} from "../src/featureFlags.js";
import { registerFeatureFlagRoutes } from "../src/featureFlagRoutes.js";

const adminToken = "test-admin-token";

function createMemoryStore(): FeatureFlagStore {
  const defaults: FeatureFlag[] = [
    { key: "rungs", description: "Rungs", defaultEnabled: false, moneyMoving: false, enabled: false, organisationEnabled: null },
    { key: "vouchers", description: "Vouchers", defaultEnabled: false, moneyMoving: true, enabled: false, organisationEnabled: null },
    { key: "sdp_payouts", description: "SDP payouts", defaultEnabled: false, moneyMoving: true, enabled: false, organisationEnabled: null },
    { key: "yield", description: "Yield", defaultEnabled: false, moneyMoving: true, enabled: false, organisationEnabled: null },
  ];
  const overrides = new Map<string, boolean>();

  return {
    async list(organisationId) {
      return defaults.map((flag) => {
        const override = organisationId ? overrides.get(`${organisationId}:${flag.key}`) : undefined;
        const organisationEnabled = override ?? null;
        return {
          ...flag,
          organisationEnabled,
          enabled: evaluateFeatureFlag(flag.defaultEnabled, organisationEnabled),
        };
      });
    },
    async setDefault(key, enabled) {
      const flag = defaults.find((item) => item.key === key);
      if (!flag) throw new Error("not found");
      flag.defaultEnabled = enabled;
      flag.enabled = enabled;
      return { ...flag };
    },
    async setOrganisationOverride(key, organisationId, enabled) {
      const flag = defaults.find((item) => item.key === key);
      if (!flag) throw new Error("not found");
      const overrideKey = `${organisationId}:${key}`;
      if (enabled === null) overrides.delete(overrideKey);
      else overrides.set(overrideKey, enabled);
      const organisationEnabled = overrides.get(overrideKey) ?? null;
      return {
        ...flag,
        organisationEnabled,
        enabled: evaluateFeatureFlag(flag.defaultEnabled, organisationEnabled),
      };
    },
  };
}

describe("feature flags", () => {
  let app: FastifyInstance;
  const store = createMemoryStore();

  beforeAll(async () => {
    process.env.ADMIN_API_TOKEN = adminToken;
    app = Fastify();
    registerFeatureFlagRoutes(app, store);
    registerAdminRoutes(app, store);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    clearAuditLog();
  });

  it("uses organisation overrides before defaults and defaults unknown flags off", () => {
    expect(evaluateFeatureFlag(false, null)).toBe(false);
    expect(evaluateFeatureFlag(true, null)).toBe(true);
    expect(evaluateFeatureFlag(true, false)).toBe(false);
    expect(evaluateFeatureFlag(false, true)).toBe(true);
    expect(evaluateFeatureFlag(undefined, undefined)).toBe(false);
  });

  it("returns default-off money-moving flags and evaluates organisation targeting", async () => {
    const defaults = await app.inject({ method: "GET", url: "/feature-flags" });
    expect(defaults.statusCode).toBe(200);
    expect(defaults.json().flags).toEqual({
      rungs: false,
      vouchers: false,
      sdp_payouts: false,
      yield: false,
    });

    const update = await app.inject({
      method: "PATCH",
      url: "/admin/feature-flags/vouchers",
      headers: { "x-admin-token": adminToken, "x-admin-role": "operator", "x-admin-actor": "op-test" },
      payload: { organisationId: "coop-a", enabled: true },
    });
    expect(update.statusCode).toBe(200);

    const enabledForTarget = await app.inject({
      method: "GET",
      url: "/feature-flags?organisationId=coop-a",
    });
    expect(enabledForTarget.json().flags.vouchers).toBe(true);

    const staysOffForOtherOrg = await app.inject({
      method: "GET",
      url: "/feature-flags?organisationId=coop-b",
    });
    expect(staysOffForOtherOrg.json().flags.vouchers).toBe(false);
    expect(getAuditLog()).toHaveLength(1);
    expect(getAuditLog()[0]?.action).toBe("set_feature_flag_target");
  });

  it("rejects empty organisation identifiers", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/feature-flags?organisationId=",
    });
    expect(response.statusCode).toBe(400);
  });

  it("restricts flag management to authenticated admin roles and validates updates", async () => {
    const unauthorised = await app.inject({ method: "GET", url: "/admin/feature-flags" });
    expect(unauthorised.statusCode).toBe(401);

    const auditorWrite = await app.inject({
      method: "PATCH",
      url: "/admin/feature-flags/yield",
      headers: { "x-admin-token": adminToken, "x-admin-role": "auditor" },
      payload: { defaultEnabled: true },
    });
    expect(auditorWrite.statusCode).toBe(403);

    const invalidUpdate = await app.inject({
      method: "PATCH",
      url: "/admin/feature-flags/yield",
      headers: { "x-admin-token": adminToken, "x-admin-role": "operator" },
      payload: { defaultEnabled: true, organisationId: "coop-a", enabled: false },
    });
    expect(invalidUpdate.statusCode).toBe(400);
    expect(getAuditLog()).toHaveLength(0);
  });

});
