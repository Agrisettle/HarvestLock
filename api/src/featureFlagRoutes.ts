import type { FastifyInstance } from "fastify";
import { FeatureFlagSdk, type FeatureFlagStore } from "./featureFlags.js";

/**
 * Registers public read-only evaluation endpoints consumed by the API SDK,
 * buyer-app, coop-pwa, and warehouse-app (#625):
 *   GET /feature-flags?orgId=<org>
 *   GET /feature-flags/:flagKey?orgId=<org>
 */
export function registerFeatureFlagRoutes(
  app: FastifyInstance,
  store: FeatureFlagStore,
): void {
  const sdk = new FeatureFlagSdk(store);

  app.get<{ Querystring: { orgId?: string } }>("/feature-flags", async (req) => {
    const orgId = typeof req.query?.orgId === "string" && req.query.orgId.trim()
      ? req.query.orgId.trim()
      : null;
    const flags = await sdk.evaluateAll(orgId);
    return { orgId, flags };
  });

  app.get<{ Params: { flagKey: string }; Querystring: { orgId?: string } }>(
    "/feature-flags/:flagKey",
    async (req) => {
      const orgId = typeof req.query?.orgId === "string" && req.query.orgId.trim()
        ? req.query.orgId.trim()
        : null;
      const evaluation = await sdk.evaluate(req.params.flagKey, orgId);
      return { orgId, ...evaluation };
    },
  );
}
