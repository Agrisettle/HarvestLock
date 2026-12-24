import type { FastifyInstance } from "fastify";
import { BadRequestError } from "./errors.js";
import type { FeatureFlagStore } from "./featureFlags.js";

export function registerFeatureFlagRoutes(app: FastifyInstance, store: FeatureFlagStore): void {
  app.get<{ Querystring: { organisationId?: string } }>("/feature-flags", async (req) => {
    const rawOrganisationId: unknown = req.query.organisationId;
    if (rawOrganisationId !== undefined && typeof rawOrganisationId !== "string") {
      throw new BadRequestError("organisationId must be a string");
    }
    const organisationId = typeof rawOrganisationId === "string" ? rawOrganisationId.trim() : undefined;
    if (rawOrganisationId !== undefined && (!organisationId || organisationId.length > 200)) {
      throw new BadRequestError("organisationId must be a non-empty string of at most 200 characters");
    }
    const flags = await store.list(organisationId);
    return { flags: Object.fromEntries(flags.map(({ key, enabled }) => [key, enabled])) };
  });
}
