import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  executeAuditedAdminAction,
  getAuditLog,
  type AdminActor,
  type AdminRole,
} from "./audit.js";
import {
  InMemoryFeatureFlagStore,
  type FeatureFlagStore,
} from "../featureFlags.js";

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

export interface RegisterAdminRoutesOptions {
  featureFlagStore?: FeatureFlagStore;
}

export function registerAdminRoutes(
  app: FastifyInstance,
  options: RegisterAdminRoutesOptions = {},
): void {
  const readGuard = requireRole(["auditor", "operator", "superadmin"]);
  const writeGuard = requireRole(["operator", "superadmin"]);
  const flagStore = options.featureFlagStore ?? new InMemoryFeatureFlagStore();

  app.register(
    async (admin) => {
      // Views
      admin.get("/parties", { preHandler: readGuard }, async () => ({ items: [] }));
      admin.get("/commitments", { preHandler: readGuard }, async () => ({ items: [] }));
      admin.get("/jobs", { preHandler: readGuard }, async () => ({ items: [] }));
      admin.get("/webhooks", { preHandler: readGuard }, async () => ({ items: [] }));
      admin.get("/reconciliation", { preHandler: readGuard }, async () => ({
        status: "ok",
        discrepancies: [],
      }));
      admin.get("/appeals", { preHandler: readGuard }, async () => ({ items: [] }));
      admin.get("/audit-log", { preHandler: readGuard }, async () => ({
        items: getAuditLog(),
      }));
      admin.get("/feature-flags", { preHandler: readGuard }, async () => ({
        items: await flagStore.listFlags(),
      }));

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

      admin.put<{
        Params: { flagKey: string };
        Body: {
          description?: string;
          moneyMoving?: boolean;
          defaultEnabled?: boolean;
          rolloutPct?: number;
        };
      }>("/feature-flags/:flagKey", { preHandler: writeGuard }, async (req, reply) => {
        const actor = getActor(req);
        try {
          const { result, auditEntry } = await executeAuditedAdminAction(
            actor,
            "upsert_feature_flag",
            "feature_flag",
            req.params.flagKey,
            {
              description: req.body?.description,
              moneyMoving: req.body?.moneyMoving,
              defaultEnabled: req.body?.defaultEnabled,
              rolloutPct: req.body?.rolloutPct,
            },
            () =>
              flagStore.upsertFlag({
                flagKey: req.params.flagKey,
                description: req.body?.description,
                moneyMoving: req.body?.moneyMoving,
                defaultEnabled: req.body?.defaultEnabled,
                rolloutPct: req.body?.rolloutPct,
                updatedBy: actor.id,
              }),
          );
          return { flag: result, auditId: auditEntry.id };
        } catch (err) {
          return reply.code(400).send({
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });

      admin.put<{
        Params: { flagKey: string; orgId: string };
        Body: { enabled?: boolean };
      }>(
        "/feature-flags/:flagKey/orgs/:orgId",
        { preHandler: writeGuard },
        async (req, reply) => {
          if (typeof req.body?.enabled !== "boolean") {
            return reply.code(400).send({ error: "enabled must be a boolean" });
          }
          const actor = getActor(req);
          try {
            const { result, auditEntry } = await executeAuditedAdminAction(
              actor,
              "set_feature_flag_org_override",
              "feature_flag_org_override",
              `${req.params.flagKey}:${req.params.orgId}`,
              { enabled: req.body.enabled },
              () =>
                flagStore.setOrgOverride(
                  req.params.flagKey,
                  req.params.orgId,
                  req.body.enabled as boolean,
                  actor.id,
                ),
            );
            return { override: result, auditId: auditEntry.id };
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            return reply.code(message.includes("Unknown feature flag") ? 404 : 400).send({
              error: message,
            });
          }
        },
      );

      admin.delete<{ Params: { flagKey: string; orgId: string } }>(
        "/feature-flags/:flagKey/orgs/:orgId",
        { preHandler: writeGuard },
        async (req) => {
          const actor = getActor(req);
          const { result, auditEntry } = await executeAuditedAdminAction(
            actor,
            "delete_feature_flag_org_override",
            "feature_flag_org_override",
            `${req.params.flagKey}:${req.params.orgId}`,
            {},
            () => flagStore.deleteOrgOverride(req.params.flagKey, req.params.orgId),
          );
          return { deleted: result, auditId: auditEntry.id };
        },
      );
    },
    { prefix: "/admin" },
  );
}
