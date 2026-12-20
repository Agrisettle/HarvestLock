import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "../db/pool.js";
import { BadRequestError, HttpError, ServiceUnavailableError } from "../errors.js";
import { mapTermiiDlrStatus, type TermiiDlrPayload } from "./provider.js";

/**
 * Issue #546: Termii's DLR webhook (https://developers.termii.com/dlr)
 * carries no request signature, only whatever Termii is told to send back
 * as a querystring token when the webhook URL is registered. So the
 * shared secret here is checked as a `?token=` query parameter, not a
 * header HMAC like payouts/webhooks.ts's SDP webhook -- that is Termii's
 * own mechanism, not a choice made here; it is still compared with
 * timingSafeEqual rather than `===` since both are secrets.
 */
export function verifySmsWebhookToken(secret: string, given: string | undefined): boolean {
  if (!given) return false;
  const expected = Buffer.from(secret);
  const actual = Buffer.from(given);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export interface SmsDlrOutcome {
  ok: true;
  duplicate?: boolean;
  matched: boolean;
  status?: "delivered" | "dlr_failed";
}

/**
 * Applies one delivery receipt. Idempotent by (provider, message_id,
 * status) -- a gateway's at-least-once webhook retrying the same receipt
 * must not flip delivered_at back and forth, and an already-terminal
 * message (the DLR arrived after this app's own MAX_SMS_ATTEMPTS gave up,
 * or a second receipt disagreeing with the first) is left as the first
 * terminal status recorded, not overwritten.
 */
export async function applySmsDeliveryReceipt(
  provider: string,
  payload: TermiiDlrPayload,
): Promise<SmsDlrOutcome> {
  const messageId = payload.message_id?.trim();
  if (!messageId) throw new BadRequestError("delivery receipt has no message_id");
  const mapped = mapTermiiDlrStatus(payload.status);
  if (!mapped) {
    // A non-terminal status (queued/sent-to-carrier) -- nothing to record yet.
    return { ok: true, matched: false };
  }

  const eventId = createHash("sha256").update(`${provider}:${messageId}:${mapped}`).digest("hex");
  const inserted = await pool.query<{ event_id: string }>(
    `INSERT INTO sms_webhook_events (event_id, provider, message_id, outcome)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id`,
    [eventId, provider, messageId, mapped],
  );
  if (!inserted.rows[0]) {
    return { ok: true, duplicate: true, matched: true, status: mapped };
  }

  const { rowCount } = await pool.query(
    `UPDATE sms_messages
     SET status = $2,
         delivered_at = CASE WHEN $2 = 'delivered' THEN now() ELSE delivered_at END,
         dlr_detail = $3
     WHERE provider_message_id = $1 AND status IN ('sent', 'delivered', 'dlr_failed')`,
    [messageId, mapped, payload.status ?? null],
  );
  return { ok: true, matched: (rowCount ?? 0) > 0, status: mapped };
}

export function registerSmsWebhookRoutes(app: FastifyInstance) {
  app.post<{ Querystring: { token?: string }; Body: TermiiDlrPayload }>(
    "/webhooks/sms/termii",
    async (req: FastifyRequest<{ Querystring: { token?: string }; Body: TermiiDlrPayload }>, reply) => {
      const secret = process.env.SMS_WEBHOOK_TOKEN;
      if (!secret) throw new ServiceUnavailableError("SMS delivery-receipt webhook token is not configured");
      if (!verifySmsWebhookToken(secret, req.query.token)) {
        throw new HttpError(401, "invalid SMS webhook token");
      }
      const outcome = await applySmsDeliveryReceipt("termii", req.body ?? {});
      return reply.send(outcome);
    },
  );
}
