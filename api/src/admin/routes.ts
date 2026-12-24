import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  executeAuditedAdminAction,
  getAuditLog,
  type AdminActor,
  type AdminRole,
} from "./audit.js";
import { BadRequestError } from "../errors.js";
import type { FeatureFlagStore } from "../featureFlags.js";

const VALID_ROLES = new Set<AdminRole>(["auditor", "operator", "superadmin"]);

function parseAdminActor(req: FastifyRequest): AdminActor | null {
  const expectedToken = process.env.ADMIN_API_TOKEN ?? "dev-admin-token";
  const authHeader = req.headers.authorization;
  const tokenHeader = req.headers["x-admin-token"];
  const providedToken =
    typeof tokenHeader === "string"
      ? tokenHeader
      : typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length)
        : undefined;

  if (!providedToken || providedToken !== expectedToken) {
    return null;
  }

  const rawRole = req.headers["x-admin-role"];
  const role: AdminRole =
    typeof rawRole === "string" && VALID_ROLES.has(rawRole as AdminRole)
      ? (rawRole as AdminRole)
      : "operator";

  const rawActor = req.headers["x-admin-actor"];
  const id = typeof rawActor === "string" && rawActor.trim().length > 0 ? rawActor.trim() : "operator-1";

  return { id, role };
}

function requireRole(allowed: AdminRole[]) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const actor = parseAdminActor(req);
    if (!actor) {
      await reply.code(401).send({ error: "Unauthorized: valid admin token required" });
      return;
    }
    if (!allowed.includes(actor.role)) {
      await reply.code(403).send({ error: `Forbidden: role '${actor.role}' cannot perform this action` });
      return;
    }
    (req as FastifyRequest & { adminActor?: AdminActor }).adminActor = actor;
  };
}

function getActor(req: FastifyRequest): AdminActor {
  return (req as FastifyRequest & { adminActor: AdminActor }).adminActor;
}

export function registerAdminRoutes(app: FastifyInstance, featureFlagStore?: FeatureFlagStore): void {
  const readGuard = requireRole(["auditor", "operator", "superadmin"]);
  const writeGuard = requireRole(["operator", "superadmin"]);

  app.register(
    async (admin) => {
      // Views
      admin.get("/parties", { preHandler: readGuard }, async () => ({ items: [] }));
      admin.get("/commitments", { preHandler: readGuard }, async () => ({ items: [] }));
      // No /jobs stub here: src/jobs/routes.ts owns GET /admin/jobs for
      // real (#588); a stub here collided with it at registration.
      admin.get("/webhooks", { preHandler: readGuard }, async () => ({ items: [] }));
      admin.get("/reconciliation", { preHandler: readGuard }, async () => ({
        status: "ok",
        discrepancies: [],
      }));
      admin.get("/appeals", { preHandler: readGuard }, async () => ({ items: [] }));
      admin.get("/audit-log", { preHandler: readGuard }, async () => ({
        items: getAuditLog(),
      }));

      if (featureFlagStore) {
        admin.get<{ Querystring: { organisationId?: string } }>(
          "/feature-flags",
          { preHandler: readGuard },
          async (req) => {
            const rawOrganisationId: unknown = req.query.organisationId;
            if (rawOrganisationId !== undefined && typeof rawOrganisationId !== "string") {
              throw new BadRequestError("organisationId must be a string");
            }
            const organisationId =
              typeof rawOrganisationId === "string" ? rawOrganisationId.trim() : undefined;
            if (rawOrganisationId !== undefined && (!organisationId || organisationId.length > 200)) {
              throw new BadRequestError("organisationId must be a non-empty string of at most 200 characters");
            }
            return { items: await featureFlagStore.list(organisationId) };
          },
        );

        admin.patch<{
          Params: { key: string };
          Body: { defaultEnabled?: unknown; organisationId?: unknown; enabled?: unknown };
        }>(
          "/feature-flags/:key",
          { preHandler: writeGuard },
          async (req) => {
            const { defaultEnabled, organisationId, enabled } = req.body ?? {};
            const actor = getActor(req);
            if (typeof defaultEnabled === "boolean" && organisationId === undefined && enabled === undefined) {
              const { result, auditEntry } = await executeAuditedAdminAction(
                actor,
                "set_feature_flag_default",
                "feature_flag",
                req.params.key,
                { enabled: defaultEnabled },
                () => featureFlagStore.setDefault(req.params.key, defaultEnabled, actor.id),
              );
              return { flag: result, auditId: auditEntry.id };
            }
            if (
              defaultEnabled === undefined &&
              typeof organisationId === "string" &&
              organisationId.trim().length > 0 &&
              (typeof enabled === "boolean" || enabled === null)
            ) {
              const normalisedOrganisationId = organisationId.trim();
              const { result, auditEntry } = await executeAuditedAdminAction(
                actor,
                "set_feature_flag_target",
                "feature_flag",
                `${req.params.key}:${normalisedOrganisationId}`,
                { organisationId: normalisedOrganisationId, enabled },
                () =>
                  featureFlagStore.setOrganisationOverride(
                    req.params.key,
                    normalisedOrganisationId,
                    enabled,
                    actor.id,
                  ),
              );
              return { flag: result, auditId: auditEntry.id };
            }
            throw new BadRequestError(
              "provide either defaultEnabled, or organisationId with enabled (boolean or null)",
            );
          },
        );
      }

      // Audited mutating actions
      admin.post<{ Params: { address: string }; Body: { notes?: string } }>(
        "/parties/:address/approve-kyb",
        { preHandler: writeGuard },
        async (req) => {
          const actor = getActor(req);
          const { result, auditEntry } = await executeAuditedAdminAction(
            actor,
            "approve_kyb",
            "party",
            req.params.address,
            { notes: req.body?.notes ?? null },
            () => ({ address: req.params.address, kybStatus: "approved" }),
          );
          return { ...result, auditId: auditEntry.id };
        },
      );

      admin.post<{ Params: { contractId: string; proposalId: string }; Body: { resolution?: string } }>(
        "/commitments/:contractId/proposals/:proposalId/resolve",
        { preHandler: writeGuard },
        async (req) => {
          const actor = getActor(req);
          const { result, auditEntry } = await executeAuditedAdminAction(
            actor,
            "resolve_stuck_proposal",
            "proposal",
            `${req.params.contractId}:${req.params.proposalId}`,
            { resolution: req.body?.resolution ?? "manual_resolve" },
            () => ({
              contractId: req.params.contractId,
              proposalId: req.params.proposalId,
              resolved: true,
            }),
          );
          return { ...result, auditId: auditEntry.id };
        },
      );

      admin.post<{ Params: { webhookId: string } }>(
        "/webhooks/:webhookId/replay",
        { preHandler: writeGuard },
        async (req) => {
          const actor = getActor(req);
          const { result, auditEntry } = await executeAuditedAdminAction(
            actor,
            "replay_webhook",
            "webhook",
            req.params.webhookId,
            {},
            () => ({ webhookId: req.params.webhookId, replayed: true }),
          );
          return { ...result, auditId: auditEntry.id };
        },
      );

      admin.post<{ Params: { appealId: string }; Body: { decision?: string } }>(
        "/appeals/:appealId/resolve",
        { preHandler: writeGuard },
        async (req) => {
          const actor = getActor(req);
          const decision = req.body?.decision ?? "upheld";
          const { result, auditEntry } = await executeAuditedAdminAction(
            actor,
            "resolve_appeal",
            "appeal",
            req.params.appealId,
            { decision },
            () => ({ appealId: req.params.appealId, decision, resolved: true }),
          );
          return { ...result, auditId: auditEntry.id };
        },
      );
    },
    { prefix: "/admin" },
  );
}
