import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { pool } from "../db/pool.js";
import { backoffMs, type BackoffPolicy } from "../jobs/queue.js";
import type { CommitmentEvent } from "../events/store.js";

/**
 * Signed outbound webhooks for integrators (issue #542). When a
 * commitment event lands in the event log, every active subscription
 * whose event filter matches gets a delivery row; a worker drains due
 * rows with exponential-backoff retries and parks exhausted ones in
 * the dead-letter state (`status = 'dead'`, listable and replayable
 * by the operator). Delivery is at-least-once: a crash between the
 * integrator accepting a POST and our row update re-sends the same
 * event id, which is why every payload carries a stable `id` for the
 * receiver to dedupe on (samples in api/examples/).
 *
 * Signing: `HarvestLock-Signature: t=<unix-ms>,v1=<hex>` where v1 is
 * HMAC-SHA256(secret, `${t}.${body}`) over the exact request bytes.
 * The timestamp is inside the signed bytes and receivers must reject
 * stale timestamps (verifyWebhookSignature does), so a captured
 * request cannot be replayed later.
 */

export const SIGNATURE_HEADER = "HarvestLock-Signature";
export const EVENT_ID_HEADER = "HarvestLock-Event-Id";
export const EVENT_TYPE_HEADER = "HarvestLock-Event-Type";
export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_DELIVERY_TIMEOUT_MS = 10_000;
/** Receivers should reject signatures older than this (5 minutes). */
export const DEFAULT_TOLERANCE_MS = 5 * 60_000;

export const WEBHOOK_BACKOFF: BackoffPolicy = { baseMs: 30_000, maxMs: 60 * 60_000, jitter: 0.2 };

export interface WebhookSubscription {
  id: string;
  organisation: string;
  url: string;
  events: string[];
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

interface SubscriptionRow {
  id: string;
  organisation: string;
  url: string;
  events: string[];
  secret: string;
  active: boolean;
  created_at: Date;
  updated_at: Date;
}

function toSubscription(r: SubscriptionRow): WebhookSubscription {
  return {
    id: r.id,
    organisation: r.organisation,
    url: r.url,
    events: r.events,
    active: r.active,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

/** `*` matches everything; otherwise an exact event-type match is required. */
export function subscriptionMatches(events: readonly string[], eventType: string): boolean {
  return events.includes("*") || events.includes(eventType);
}

export function generateWebhookSecret(): string {
  return randomBytes(32).toString("hex");
}

export function validateSubscriptionUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`url is not a valid URL: ${url}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`url must be http(s), got ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("url must not embed credentials");
  }
  return parsed.toString();
}

/**
 * Creates a subscription and returns it WITH its secret — the only
 * place the secret ever leaves the server. A caller-supplied secret
 * is accepted (integrators who manage their own rotation) but must
 * be at least 32 characters, matching the OPERATOR_API_KEY bar.
 */
export async function createSubscription(input: {
  organisation: string;
  url: string;
  events?: string[];
  secret?: string;
}): Promise<WebhookSubscription & { secret: string }> {
  const organisation = input.organisation?.trim();
  if (!organisation) throw new Error("organisation is required");
  const url = validateSubscriptionUrl(input.url);
  const events = input.events && input.events.length > 0 ? input.events : ["*"];
  for (const e of events) {
    if (typeof e !== "string" || !/^[a-z0-9_*][a-z0-9_*-]*$/i.test(e)) {
      throw new Error(`invalid event filter: ${String(e)}`);
    }
  }
  const secret = input.secret?.trim() || generateWebhookSecret();
  if (secret.length < 32) throw new Error("secret must be at least 32 characters");
  const { rows } = await pool.query<SubscriptionRow>(
    `INSERT INTO webhook_subscriptions (organisation, url, events, secret)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [organisation, url, events, secret],
  );
  return { ...toSubscription(rows[0]!), secret };
}

export async function listSubscriptions(organisation?: string): Promise<WebhookSubscription[]> {
  const { rows } = await pool.query<SubscriptionRow>(
    `SELECT * FROM webhook_subscriptions
      WHERE ($1::text IS NULL OR organisation = $1)
      ORDER BY created_at, id`,
    [organisation ?? null],
  );
  return rows.map(toSubscription);
}

export async function deactivateSubscription(id: string): Promise<WebhookSubscription | null> {
  const { rows } = await pool.query<SubscriptionRow>(
    `UPDATE webhook_subscriptions SET active = false, updated_at = now() WHERE id = $1 RETURNING *`,
    [id],
  );
  return rows[0] ? toSubscription(rows[0]) : null;
}

/** The webhook envelope for one commitment event. `id` is stable across retries for receiver dedupe. */
export function buildWebhookPayload(event: CommitmentEvent): Record<string, unknown> {
  return {
    id: `evt_${event.id}`,
    type: event.eventType,
    created: event.occurredAt,
    commitmentId: event.contractId,
    data: {
      eventId: event.id,
      source: event.source,
      statusFrom: event.statusFrom,
      statusTo: event.statusTo,
      ledgerSequence: event.ledgerSequence,
      txHash: event.txHash,
      rpcEventId: event.rpcEventId,
      buyer: event.buyerAddress,
      cooperative: event.cooperativeAddress,
      warehouseOperator: event.warehouseAddress,
      payload: event.payload,
    },
  };
}

/**
 * Fans one event out to matching active subscriptions. Called (best-
 * effort) from the event hook on every recorded event; idempotent per
 * (subscription, event) via the unique index, so a repeated fan-out
 * (for example a cross-instance notification retry) cannot create a
 * second delivery. Returns the number of newly enqueued rows.
 */
export async function enqueueWebhookDeliveries(event: CommitmentEvent): Promise<number> {
  const { rows } = await pool.query<SubscriptionRow>(
    `SELECT * FROM webhook_subscriptions WHERE active = true`,
  );
  const matching = rows.filter((r) => subscriptionMatches(r.events, event.eventType));
  if (matching.length === 0) return 0;
  const payload = buildWebhookPayload(event);
  let created = 0;
  for (const sub of matching) {
    const inserted = await pool.query(
      `INSERT INTO webhook_deliveries (subscription_id, commitment_event_id, event_type, payload, max_attempts)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (subscription_id, commitment_event_id) WHERE commitment_event_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [sub.id, event.id, event.eventType, JSON.stringify(payload), DEFAULT_MAX_ATTEMPTS],
    );
    created += inserted.rowCount ?? 0;
  }
  return created;
}

export type WebhookDeliveryStatus = "pending" | "sending" | "delivered" | "dead";

export interface WebhookDelivery {
  id: string;
  subscriptionId: string;
  organisation: string;
  url: string;
  commitmentEventId: string | null;
  eventType: string;
  payload: Record<string, unknown>;
  status: WebhookDeliveryStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  lastStatusCode: number | null;
  createdAt: string;
  updatedAt: string;
}

interface DeliveryRow {
  id: string;
  subscription_id: string;
  organisation: string;
  url: string;
  commitment_event_id: string | null;
  event_type: string;
  payload: Record<string, unknown>;
  status: WebhookDeliveryStatus;
  attempts: number;
  max_attempts: number;
  next_attempt_at: Date;
  last_error: string | null;
  last_status_code: number | null;
  created_at: Date;
  updated_at: Date;
}

function toDelivery(r: DeliveryRow): WebhookDelivery {
  return {
    id: r.id,
    subscriptionId: r.subscription_id,
    organisation: r.organisation,
    url: r.url,
    commitmentEventId: r.commitment_event_id,
    eventType: r.event_type,
    payload: r.payload,
    status: r.status,
    attempts: r.attempts,
    maxAttempts: r.max_attempts,
    nextAttemptAt: r.next_attempt_at.toISOString(),
    lastError: r.last_error,
    lastStatusCode: r.last_status_code,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

const DELIVERY_SELECT = `
  SELECT d.id, d.subscription_id, s.organisation, s.url, d.commitment_event_id, d.event_type,
         d.payload, d.status, d.attempts, d.max_attempts, d.next_attempt_at,
         d.last_error, d.last_status_code, d.created_at, d.updated_at
    FROM webhook_deliveries d JOIN webhook_subscriptions s ON s.id = d.subscription_id`;

export async function listDeliveries(filter: {
  status?: WebhookDeliveryStatus;
  organisation?: string;
  limit?: number;
}): Promise<WebhookDelivery[]> {
  const { rows } = await pool.query<DeliveryRow>(
    `${DELIVERY_SELECT}
      WHERE ($1::text IS NULL OR d.status = $1) AND ($2::text IS NULL OR s.organisation = $2)
      ORDER BY d.created_at DESC, d.id DESC LIMIT $3`,
    [filter.status ?? null, filter.organisation ?? null, Math.min(Math.max(filter.limit ?? 50, 1), 200)],
  );
  return rows.map(toDelivery);
}

export async function getDelivery(id: string): Promise<WebhookDelivery | null> {
  const { rows } = await pool.query<DeliveryRow>(`${DELIVERY_SELECT} WHERE d.id = $1`, [id]);
  return rows[0] ? toDelivery(rows[0]) : null;
}

/** Manual replay from the dead-letter list: back to pending with a fresh attempt budget, due now. */
export async function replayDelivery(id: string): Promise<WebhookDelivery | null> {
  const { rows } = await pool.query(
    `UPDATE webhook_deliveries
        SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL, updated_at = now()
      WHERE id = $1 AND status = 'dead' RETURNING id`,
    [id],
  );
  if (!rows[0]) return null;
  return getDelivery(id);
}

/** HMAC-SHA256 hex over `${timestampMs}.${body}` — the exact bytes a receiver recomputes. */
export function signWebhookPayload(secret: string, timestampMs: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestampMs}.${body}`).digest("hex");
}

export function buildSignatureHeader(secret: string, timestampMs: number, body: string): string {
  return `t=${timestampMs},v1=${signWebhookPayload(secret, timestampMs, body)}`;
}

/**
 * Verifies a `HarvestLock-Signature` header (or a bare v1 hex with an
 * explicit timestamp) against the exact received body bytes. False
 * for stale timestamps, malformed headers, or any mismatch — never
 * throws on attacker-controlled input.
 */
export function verifyWebhookSignature(input: {
  secret: string;
  body: string;
  signatureHeader?: string | null;
  timestampMs?: number;
  signatureHex?: string;
  toleranceMs?: number;
  nowMs?: number;
}): boolean {
  try {
    let timestamp = input.timestampMs;
    let signature = input.signatureHex;
    if (!signature && input.signatureHeader) {
      const parts = Object.fromEntries(
        input.signatureHeader.split(",").map((kv) => {
          const i = kv.indexOf("=");
          return i < 0 ? [kv.trim(), ""] : [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
        }),
      );
      if (timestamp === undefined && parts.t) timestamp = Number(parts.t);
      signature = parts.v1;
    }
    if (timestamp === undefined || !signature) return false;
    if (!Number.isInteger(timestamp)) return false;
    const now = input.nowMs ?? Date.now();
    if (Math.abs(now - timestamp) > (input.toleranceMs ?? DEFAULT_TOLERANCE_MS)) return false;
    if (!/^[0-9a-f]{64}$/i.test(signature)) return false;
    const expected = signWebhookPayload(input.secret, timestamp, input.body);
    return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(signature, "hex"));
  } catch {
    return false;
  }
}

export interface DeliverResult {
  delivered: number;
  retrying: number;
  dead: number;
}

type FetchFn = typeof fetch;

/**
 * Drains due deliveries. Claims with SKIP LOCKED (concurrent drainers
 * never send the same row), POSTs the signed payload, and on failure
 * schedules the next attempt with exponential backoff + jitter until
 * the attempt budget is spent, when the row goes `dead` (the
 * dead-letter list) instead of looping forever. A subscription that
 * was deactivated after enqueue is skipped to `dead` on first sight —
 * delivering to it would surprise nobody happily.
 */
export async function deliverDueWebhooks(opts: {
  fetchImpl?: FetchFn;
  now?: Date;
  limit?: number;
  timeoutMs?: number;
  backoff?: BackoffPolicy;
  random?: () => number;
}): Promise<DeliverResult> {
  const now = opts.now ?? new Date();
  const doFetch = opts.fetchImpl ?? fetch;
  // Claim in a short transaction: lock the due delivery rows (of d
  // only — the subscription join is read-only), flip them to
  // `sending`, then release so the network calls below run unlocked.
  const claimClient = await pool.connect();
  let rows: (DeliveryRow & { secret: string | null; active: boolean })[];
  try {
    await claimClient.query("BEGIN");
    const claimed = await claimClient.query<DeliveryRow & { secret: string | null; active: boolean }>(
      `SELECT d.id, d.subscription_id, s.organisation, s.url, d.commitment_event_id, d.event_type,
              d.payload, d.status, d.attempts, d.max_attempts, d.next_attempt_at, d.last_error,
              d.last_status_code, d.created_at, d.updated_at, s.secret, s.active
         FROM webhook_deliveries d JOIN webhook_subscriptions s ON s.id = d.subscription_id
        WHERE (d.status = 'pending' AND d.next_attempt_at <= $1)
           OR (d.status = 'sending' AND d.updated_at < $1 - interval '5 minutes')
        ORDER BY d.next_attempt_at, d.id
        FOR UPDATE OF d SKIP LOCKED
        LIMIT $2`,
      [now, opts.limit ?? 50],
    );
    rows = claimed.rows;
    if (rows.length > 0) {
      await claimClient.query(
        `UPDATE webhook_deliveries SET status = 'sending', updated_at = $1 WHERE id = ANY($2::uuid[])`,
        [now, rows.map((r) => r.id)],
      );
    }
    await claimClient.query("COMMIT");
  } catch (err) {
    await claimClient.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    claimClient.release();
  }

  const result: DeliverResult = { delivered: 0, retrying: 0, dead: 0 };
  for (const row of rows) {
    const finish = async (values: {
      status: "delivered" | "pending" | "dead";
      nextAttemptAt?: Date;
      lastError?: string | null;
      lastStatusCode?: number | null;
      attempts?: number;
    }) => {
      await pool.query(
        `UPDATE webhook_deliveries
            SET status = $2, attempts = COALESCE($3, attempts), next_attempt_at = COALESCE($4, next_attempt_at),
                last_error = $5, last_status_code = COALESCE($6, last_status_code), updated_at = now()
          WHERE id = $1`,
        [row.id, values.status, values.attempts ?? null, values.nextAttemptAt ?? null, values.lastError ?? null, values.lastStatusCode ?? null],
      );
    };

    if (!row.active || !row.secret) {
      await finish({ status: "dead", lastError: "subscription is no longer active" });
      result.dead++;
      continue;
    }

    const body = JSON.stringify(row.payload);
    const timestamp = now.getTime();
    let statusCode: number | null = null;
    let errorMessage: string | null = null;
    let ok = false;
    try {
      const res = await doFetch(row.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [SIGNATURE_HEADER]: buildSignatureHeader(row.secret, timestamp, body),
          [EVENT_ID_HEADER]: `evt_${row.commitment_event_id ?? row.id}`,
          [EVENT_TYPE_HEADER]: row.event_type,
        },
        body,
        signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS),
      });
      statusCode = res.status;
      ok = res.ok;
      if (!ok) errorMessage = `integrator responded HTTP ${res.status}`;
      // Drain the body so the connection can be reused/closed cleanly.
      await res.arrayBuffer().catch(() => undefined);
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }

    if (ok) {
      await finish({ status: "delivered", lastError: null, lastStatusCode: statusCode });
      result.delivered++;
      continue;
    }
    const attempts = row.attempts + 1;
    if (attempts >= row.max_attempts) {
      await finish({ status: "dead", attempts, lastError: errorMessage, lastStatusCode: statusCode });
      result.dead++;
    } else {
      const delay = backoffMs(attempts, opts.backoff ?? WEBHOOK_BACKOFF, opts.random);
      await finish({
        status: "pending",
        attempts,
        nextAttemptAt: new Date(now.getTime() + delay),
        lastError: errorMessage,
        lastStatusCode: statusCode,
      });
      result.retrying++;
    }
  }
  return result;
}
