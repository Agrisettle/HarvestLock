import type { FastifyInstance, FastifyRequest } from "fastify";
import { BadRequestError, ForbiddenError } from "./errors.js";
import { isOperator } from "./payouts/routes.js";
import { smsProviderFromEnv } from "./sms/provider.js";
import { reverseVoucher, runVoucherLifecycle } from "./db/vouchers.js";
import { loadVoucherMetrics } from "./db/voucherMetrics.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireOperator(req: FastifyRequest): string {
  if (!isOperator(req)) throw new ForbiddenError("operator API key required");
  const actor = req.headers["x-operator-actor"];
  return typeof actor === "string" && actor.trim() ? actor.trim() : "operator";
}

/** Voucher lifecycle (#529) and voucher programme metrics (#530). */
export async function voucherRoutes(app: FastifyInstance) {
  app.post<{ Params: { voucherId: string }; Body: { reason?: string } }>(
    "/vouchers/:voucherId/reverse",
    async (req) => {
      if (!UUID.test(req.params.voucherId)) {
        throw new BadRequestError(`voucherId must be a UUID, got ${req.params.voucherId}`);
      }
      const actor = requireOperator(req);
      const reason = typeof req.body?.reason === "string" ? req.body.reason : "";
      return reverseVoucher({ voucherId: req.params.voucherId, reason, actor });
    },
  );

  // Convenience alias accepting either a voucher id or the plaintext code.
  app.post<{ Body: { voucherId?: string; code?: string; reason?: string } }>(
    "/vouchers/reverse",
    async (req) => {
      const actor = requireOperator(req);
      const voucherId = req.body?.voucherId;
      if (voucherId !== undefined && !UUID.test(voucherId)) {
        throw new BadRequestError(`voucherId must be a UUID, got ${voucherId}`);
      }
      const reason = typeof req.body?.reason === "string" ? req.body.reason : "";
      return reverseVoucher({
        voucherId,
        code: typeof req.body?.code === "string" ? req.body.code : undefined,
        reason,
        actor,
      });
    },
  );

  // Manual run of the nightly reminder + expiry job (operator).
  app.post<{ Body: { now?: string; reminderDays?: number } }>("/vouchers/expire", async (req) => {
    requireOperator(req);
    const now = req.body?.now ? new Date(req.body.now) : new Date();
    if (!Number.isFinite(now.getTime())) throw new BadRequestError("now must be a valid ISO timestamp");
    const reminderDays = req.body?.reminderDays;
    if (reminderDays !== undefined && (!Number.isInteger(reminderDays) || reminderDays < 0)) {
      throw new BadRequestError("reminderDays must be a non-negative integer");
    }
    return runVoucherLifecycle({ provider: smsProviderFromEnv(), now, reminderDays });
  });

  // #530: aggregate voucher programme metrics, no PII.
  app.get("/metrics/vouchers", async () => loadVoucherMetrics());
}
