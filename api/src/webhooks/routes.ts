import type { FastifyInstance } from "fastify";
import { BadRequestError, ForbiddenError, NotFoundError } from "../errors.js";
import { isOperator } from "../payouts/routes.js";
import {
  createSubscription,
  deactivateSubscription,
  getDelivery,
  listDeliveries,
  listSubscriptions,
  replayDelivery,
  type WebhookDeliveryStatus,
} from "./webhooks.js";

/**
 * Integrator webhook management (issue #542): subscriptions per
 * organisation (URL, event filter, signing secret), the delivery
 * outbox including the dead-letter list, and manual replay. Operator
 * key only (x-operator-key, OPERATOR_API_KEY), like /admin/jobs —
 * there is no integrator session model yet, so self-service signup
 * is deliberately not faked here; an operator creates the
 * subscription and hands over the one-time secret.
 */

function requireOperator(req: import("fastify").FastifyRequest): void {
  if (!isOperator(req)) throw new ForbiddenError("operator only: send x-operator-key");
}

const STATUSES = ["pending", "sending", "delivered", "dead"] as const;

export function registerWebhookRoutes(app: FastifyInstance): void {
  app.post<{
    Body: { organisation?: string; url?: string; events?: string[]; secret?: string };
  }>("/webhooks/subscriptions", async (req, reply) => {
    requireOperator(req);
    if (typeof req.body?.organisation !== "string" || !req.body.organisation.trim()) {
      throw new BadRequestError("organisation is required");
    }
    if (typeof req.body?.url !== "string" || !req.body.url.trim()) {
      throw new BadRequestError("url is required");
    }
    if (req.body.events !== undefined && (!Array.isArray(req.body.events) || req.body.events.some((e) => typeof e !== "string"))) {
      throw new BadRequestError("events must be an array of event type strings (or ['*'] for all)");
    }
    try {
      const created = await createSubscription({
        organisation: req.body.organisation,
        url: req.body.url,
        events: req.body.events,
        secret: typeof req.body.secret === "string" ? req.body.secret : undefined,
      });
      const { secret, ...subscription } = created;
      // The secret appears exactly once: here, at creation. No read
      // route ever returns it.
      return reply.code(201).send({ subscription, secret });
    } catch (err) {
      if (err instanceof BadRequestError) throw err;
      throw new BadRequestError(err instanceof Error ? err.message : String(err));
    }
  });

  app.get<{ Querystring: { organisation?: string } }>("/webhooks/subscriptions", async (req) => {
    requireOperator(req);
    return { subscriptions: await listSubscriptions(req.query.organisation) };
  });

  app.delete<{ Params: { id: string } }>("/webhooks/subscriptions/:id", async (req) => {
    requireOperator(req);
    const subscription = await deactivateSubscription(req.params.id);
    if (!subscription) throw new NotFoundError(`webhook subscription not found: ${req.params.id}`);
    return { subscription };
  });

  app.get<{ Querystring: { status?: string; organisation?: string; limit?: string } }>(
    "/webhooks/deliveries",
    async (req) => {
      requireOperator(req);
      const status = req.query.status ?? "dead";
      if (!(STATUSES as readonly string[]).includes(status)) {
        throw new BadRequestError(`status must be one of ${STATUSES.join(", ")}`);
      }
      const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new BadRequestError("limit must be a positive integer");
      return {
        deliveries: await listDeliveries({
          status: status as WebhookDeliveryStatus,
          organisation: req.query.organisation,
          limit,
        }),
      };
    },
  );

  app.post<{ Params: { id: string } }>("/webhooks/deliveries/:id/replay", async (req) => {
    requireOperator(req);
    const replayed = await replayDelivery(req.params.id);
    if (!replayed) {
      const existing = await getDelivery(req.params.id);
      if (!existing) throw new NotFoundError(`webhook delivery not found: ${req.params.id}`);
      throw new BadRequestError(`delivery ${req.params.id} is ${existing.status}; only a dead delivery can be replayed`);
    }
    return { delivery: replayed };
  });
}
