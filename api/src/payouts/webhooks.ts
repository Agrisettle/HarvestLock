import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "../db/pool.js";
import { BadRequestError, HttpError, NotFoundError, ServiceUnavailableError } from "../errors.js";
import { transition, type PayoutStatus } from "./payouts.js";

/** Default allowed clock skew for a signed webhook, in milliseconds. */
export const WEBHOOK_TOLERANCE_MS = 5 * 60_000;

export function computeSdpSignature(secret: string, timestamp: string, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

export interface VerifyWebhookInput {
  secret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: string;
  now?: Date;
  toleranceMs?: number;
}

/** Verifies `X-SDP-Signature: sha256=<HMAC-SHA256(secret, timestamp + "." + rawBody)>`. */
export function verifySdpWebhook({
  secret,
  timestamp,
  signature,
  rawBody,
  now = new Date(),
  toleranceMs = WEBHOOK_TOLERANCE_MS,
}: VerifyWebhookInput): { ok: true } | { ok: false; reason: "missing" | "timestamp" | "signature" } {
  if (!timestamp || !signature) return { ok: false, reason: "missing" };
  if (!/^\d{10,13}$/.test(timestamp)) return { ok: false, reason: "timestamp" };
  const tsMs = timestamp.length === 13 ? Number(timestamp) : Number(timestamp) * 1000;
  if (!Number.isFinite(tsMs) || Math.abs(now.getTime() - tsMs) > toleranceMs) {
    return { ok: false, reason: "timestamp" };
  }
  const hex = signature.startsWith("sha256=") ? signature.slice("sha256=".length) : signature;
  if (!/^[a-f0-9]{64}$/i.test(hex)) return { ok: false, reason: "signature" };
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest();
  const given = Buffer.from(hex, "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: "signature" };
  }
  return { ok: true };
}

interface WebhookPayment {
  id?: string;
  external_id?: string;
  status?: string;
  amount?: string;
  stellar_transaction_id?: string;
}

export interface SdpWebhookBody {
  id?: string;
  event_id?: string;
  type?: string;
  event_type?: string;
  status?: string;
  disbursement_id?: string;
  disbursement?: { id?: string; status?: string };
  payment?: WebhookPayment & { disbursement_id?: string };
  payments?: WebhookPayment[];
  data?: {
    id?: string;
    disbursement_id?: string;
    status?: string;
    disbursement?: { id?: string; status?: string };
    payment?: WebhookPayment & { disbursement_id?: string };
    payments?: WebhookPayment[];
  };
  timestamp?: string | number;
  created_at?: string;
  occurred_at?: string;
}

function extractExternalId(body: SdpWebhookBody): string | undefined {
  return (
    body.disbursement_id ??
    body.disbursement?.id ??
    body.data?.disbursement_id ??
    body.data?.disbursement?.id ??
    body.data?.payment?.disbursement_id ??
    body.payment?.disbursement_id ??
    body.data?.id
  );
}

function extractPayments(body: SdpWebhookBody): WebhookPayment[] {
  const list = body.payments ?? body.data?.payments;
  if (list && list.length) return list;
  if (body.payment ?? body.data?.payment) return [body.payment ?? body.data!.payment!];
  return [];
}

function extractStatus(body: SdpWebhookBody): string | undefined {
  const explicit = body.status ?? body.disbursement?.status ?? body.data?.status ?? body.data?.disbursement?.status;
  if (explicit) return explicit;
  const payments = extractPayments(body);
  if (payments[0]?.status) return payments[0].status;
  const type = body.type ?? body.event_type;
  if (type) {
    const suffix = type.toLowerCase().split(".").pop() ?? "";
    if (suffix) return suffix.toUpperCase();
  }
  return undefined;
}

function mapStatus(raw: string | undefined): PayoutStatus | null {
  switch ((raw ?? "").toUpperCase()) {
    case "SUCCESS":
    case "PAID":
    case "COMPLETED":
      return "paid";
    case "FAILED":
      return "failed";
    default:
      return null;
  }
}

function eventTime(body: SdpWebhookBody, headerTimestamp: string | undefined): Date | null {
  for (const value of [body.occurred_at, body.created_at, body.timestamp]) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && /^\d{10,13}$/.test(value)) {
      const n = Number(value);
      return new Date(value.length === 13 ? n : n * 1000);
    }
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  if (headerTimestamp && /^\d{10,13}$/.test(headerTimestamp)) {
    const n = Number(headerTimestamp);
    return new Date(headerTimestamp.length === 13 ? n : n * 1000);
  }
  return null;
}

export interface WebhookOutcome {
  ok: true;
  duplicate?: boolean;
  ignored?: boolean;
  externalId: string;
  status?: PayoutStatus;
}

/**
 * Applies one verified SDP webhook. Events are at-least-once and may arrive out
 * of order, so this is idempotent by event id and never moves a payout back
 * from a terminal state or from a newer provider event.
 */
export async function applySdpWebhook(
  body: SdpWebhookBody,
  opts: { rawBody: string; headerTimestamp?: string; log?: (message: string) => void },
): Promise<WebhookOutcome> {
  const externalId = extractExternalId(body);
  if (!externalId) throw new BadRequestError("webhook has no disbursement or payment id");

  const payout = (
    await pool.query<{ id: string; status: PayoutStatus }>(
      "SELECT id, status FROM payouts WHERE external_id = $1 ORDER BY created_at LIMIT 1",
      [externalId],
    )
  ).rows[0] ?? (
    await pool.query<{ id: string; status: PayoutStatus }>(
      `SELECT p.id, p.status FROM payouts p
       JOIN sdp_disbursements d ON d.payout_id = p.id
       WHERE d.external_id = $1 ORDER BY p.created_at LIMIT 1`,
      [externalId],
    )
  ).rows[0];

  if (!payout) {
    opts.log?.(`unknown SDP webhook payment/disbursement ${externalId}`);
    throw new NotFoundError(`unknown SDP payout ${externalId}`);
  }

  const eventId =
    body.event_id ??
    body.id ??
    createHash("sha256").update(`${opts.headerTimestamp ?? ""}.${opts.rawBody}`).digest("hex");
  const inserted = await pool.query<{ event_id: string }>(
    `INSERT INTO sdp_webhook_events (event_id, event_type, external_id, outcome)
     VALUES ($1, $2, $3, 'received')
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id`,
    [eventId, body.type ?? body.event_type ?? null, externalId],
  );
  if (!inserted.rows[0]) {
    return { ok: true, duplicate: true, externalId };
  }

  const at = eventTime(body, opts.headerTimestamp);
  const last = (
    await pool.query<{ last_event_at: Date | null }>(
      "SELECT last_event_at FROM sdp_disbursements WHERE external_id = $1",
      [externalId],
    )
  ).rows[0]?.last_event_at;
  if (at && last && at.getTime() < new Date(last).getTime()) {
    await pool.query("UPDATE sdp_webhook_events SET outcome = 'stale' WHERE event_id = $1", [eventId]);
    return { ok: true, ignored: true, externalId };
  }

  const rawStatus = extractStatus(body);
  const mapped = mapStatus(rawStatus);
  const txHash = extractPayments(body).find((p) => p.status?.toUpperCase() === "SUCCESS" || p.stellar_transaction_id)
    ?.stellar_transaction_id;

  let appliedStatus: PayoutStatus | undefined;
  if (mapped && mapped !== payout.status) {
    try {
      await transition(payout.id, mapped, "webhook", `SDP event ${eventId}`);
      appliedStatus = mapped;
      if (mapped === "paid" && txHash) {
        await pool.query("UPDATE payouts SET provider_tx_hash = $2 WHERE id = $1", [payout.id, txHash]);
      }
    } catch (err) {
      // Out-of-order terminal event: keep the newer state, record that it was ignored.
      if (err instanceof HttpError && err.statusCode === 409) {
        await pool.query("UPDATE sdp_webhook_events SET outcome = 'ignored' WHERE event_id = $1", [eventId]);
        return { ok: true, ignored: true, externalId, status: payout.status };
      }
      throw err;
    }
  }

  if (rawStatus) {
    await pool.query(
      `UPDATE sdp_disbursements SET status = $2, last_event_at = coalesce($3, last_event_at), updated_at = now()
       WHERE external_id = $1`,
      [externalId, rawStatus.toUpperCase(), at],
    );
  }
  await pool.query("UPDATE sdp_webhook_events SET outcome = $2 WHERE event_id = $1", [
    eventId,
    appliedStatus ? "applied" : "ignored",
  ]);
  return { ok: true, externalId, ...(appliedStatus ? { status: appliedStatus } : { ignored: true }) };
}

export function registerSdpWebhookRoutes(app: FastifyInstance) {
  app.post("/webhooks/sdp", async (req: FastifyRequest, reply) => {
    const secret = process.env.SDP_WEBHOOK_SECRET;
    if (!secret) throw new ServiceUnavailableError("SDP webhook secret is not configured");
    const rawBody = (req as FastifyRequest & { rawBody?: string }).rawBody ?? JSON.stringify(req.body ?? {});
    const verification = verifySdpWebhook({
      secret,
      timestamp: req.headers["x-sdp-timestamp"] as string | undefined,
      signature: req.headers["x-sdp-signature"] as string | undefined,
      rawBody,
    });
    if (!verification.ok) {
      if (verification.reason === "timestamp") {
        throw new BadRequestError("SDP webhook timestamp is missing or outside the allowed window");
      }
      throw new HttpError(401, "invalid SDP webhook signature");
    }
    const outcome = await applySdpWebhook(req.body as SdpWebhookBody, {
      rawBody,
      headerTimestamp: req.headers["x-sdp-timestamp"] as string | undefined,
      log: (message) => req.log.warn(message),
    });
    return reply.send(outcome);
  });
}
