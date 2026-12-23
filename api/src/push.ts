import webpush from "web-push";

/**
 * Issue #624: Web Push notifications for buyers and operators.
 *
 * Pure helpers plus a small dispatcher keep delivery testable without a
 * browser or network: a store supplies subscriptions/preferences, a sender
 * performs the actual push. Preferences are checked per event. A 404/410
 * response means the browser dropped the subscription, so it is removed
 * (unsubscribe also removes it explicitly).
 */

export const PUSH_EVENTS = [
  "delivery_confirmed",
  "settlement_complete",
  "advance_released",
  "dispute_flagged",
  "dispute_resolved",
  "over_delivery_offer",
] as const;
export type PushEvent = (typeof PUSH_EVENTS)[number];

export type PushPreferences = Record<PushEvent, boolean>;

export const DEFAULT_PUSH_PREFERENCES: PushPreferences = {
  delivery_confirmed: true,
  settlement_complete: true,
  advance_released: true,
  dispute_flagged: true,
  dispute_resolved: true,
  over_delivery_offer: true,
};

export interface PushSubscriptionKeys {
  p256dh: string;
  auth: string;
}

export interface PushSubscriptionRecord {
  party: string;
  endpoint: string;
  keys: PushSubscriptionKeys;
}

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
  event: PushEvent;
}

export interface PushSender {
  send(subscription: PushSubscriptionRecord, payload: PushPayload): Promise<void>;
}

export interface PushStore {
  listSubscriptions(party: string): Promise<PushSubscriptionRecord[]>;
  getPreferences(party: string): Promise<PushPreferences>;
  deleteSubscription(party: string, endpoint: string): Promise<boolean>;
}

export interface PushLogger {
  warn(obj: object, msg: string): void;
}

export class PushValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PushValidationError";
  }
}

export function normalizePreferences(input: Partial<PushPreferences> | undefined | null): PushPreferences {
  const out = { ...DEFAULT_PUSH_PREFERENCES };
  for (const key of PUSH_EVENTS) {
    if (typeof input?.[key] === "boolean") out[key] = input[key] as boolean;
  }
  return out;
}

export function shouldDeliver(preferences: PushPreferences, event: PushEvent): boolean {
  return preferences[event] !== false;
}

/** Validates a browser PushSubscription-shaped body at the HTTP boundary. */
export function validateSubscriptionInput(input: unknown): PushSubscriptionRecord {
  if (!input || typeof input !== "object") throw new PushValidationError("A subscription object is required.");
  const body = input as { party?: unknown; subscription?: unknown };
  const party = typeof body.party === "string" ? body.party.trim() : "";
  if (!party) throw new PushValidationError("party is required.");

  const sub = body.subscription;
  if (!sub || typeof sub !== "object") throw new PushValidationError("subscription is required.");
  const s = sub as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  const endpoint = typeof s.endpoint === "string" ? s.endpoint.trim() : "";
  if (!/^https:\/\//i.test(endpoint)) throw new PushValidationError("subscription.endpoint must be an https URL.");
  const p256dh = typeof s.keys?.p256dh === "string" ? s.keys.p256dh.trim() : "";
  const auth = typeof s.keys?.auth === "string" ? s.keys.auth.trim() : "";
  if (!p256dh || !auth) throw new PushValidationError("subscription.keys.p256dh and subscription.keys.auth are required.");

  return { party, endpoint, keys: { p256dh, auth } };
}

export function buildPushPayload(event: PushEvent, data: { contractId?: string; detail?: string } = {}): PushPayload {
  const contract = data.contractId ? ` (${data.contractId.slice(0, 8)}…)` : "";
  switch (event) {
    case "delivery_confirmed":
      return {
        title: "Delivery confirmed",
        body: `The warehouse confirmed delivery for commitment${contract}.`,
        url: data.contractId ? `/?contract=${encodeURIComponent(data.contractId)}` : "/",
        tag: `delivery:${data.contractId ?? ""}`,
        event,
      };
    case "settlement_complete":
      return {
        title: "Settlement complete",
        body: `The commitment${contract} has settled.`,
        url: data.contractId ? `/?contract=${encodeURIComponent(data.contractId)}` : "/",
        tag: `settled:${data.contractId ?? ""}`,
        event,
      };
    case "advance_released":
      return {
        title: "Advance released",
        body: `An advance tranche is ready to claim for commitment${contract}.`,
        url: data.contractId ? `/?contract=${encodeURIComponent(data.contractId)}` : "/",
        tag: `advance:${data.contractId ?? ""}`,
        event,
      };
    case "dispute_flagged":
      return {
        title: "Dispute opened",
        body: `A dispute was raised on commitment${contract}.`,
        url: data.contractId ? `/?contract=${encodeURIComponent(data.contractId)}` : "/",
        tag: `dispute:${data.contractId ?? ""}`,
        event,
      };
    case "dispute_resolved":
      return {
        title: "Dispute resolved",
        body: `The dispute on commitment${contract} is resolved.`,
        url: data.contractId ? `/?contract=${encodeURIComponent(data.contractId)}` : "/",
        tag: `dispute-resolved:${data.contractId ?? ""}`,
        event,
      };
    case "over_delivery_offer":
      return {
        title: "Over-delivery offer",
        body: `A surplus delivery offer is waiting for your response${contract}.`,
        url: data.contractId ? `/?contract=${encodeURIComponent(data.contractId)}` : "/",
        tag: `over-delivery:${data.contractId ?? ""}`,
        event,
      };
  }
}

export interface DispatchOptions {
  store: PushStore;
  sender: PushSender;
  event: PushEvent;
  parties: string[];
  contractId?: string;
  log?: PushLogger;
}

export interface DispatchResult {
  sent: number;
  skippedByPreference: number;
  removedExpired: number;
  failed: number;
}

function isGoneError(err: unknown): boolean {
  const status = (err as { statusCode?: unknown; status?: unknown } | null)?.statusCode ?? (err as { status?: unknown } | null)?.status;
  return status === 404 || status === 410;
}

export async function dispatchPushEvent(opts: DispatchOptions): Promise<DispatchResult> {
  const result: DispatchResult = { sent: 0, skippedByPreference: 0, removedExpired: 0, failed: 0 };
  const payload = buildPushPayload(opts.event, { contractId: opts.contractId });
  const seen = new Set<string>();
  for (const party of opts.parties) {
    if (!party || seen.has(party)) continue;
    seen.add(party);

    const prefs = normalizePreferences(await opts.store.getPreferences(party));
    if (!shouldDeliver(prefs, opts.event)) {
      result.skippedByPreference += 1;
      continue;
    }

    const subscriptions = await opts.store.listSubscriptions(party);
    for (const subscription of subscriptions) {
      try {
        await opts.sender.send(subscription, payload);
        result.sent += 1;
      } catch (err) {
        if (isGoneError(err)) {
          await opts.store.deleteSubscription(party, subscription.endpoint);
          result.removedExpired += 1;
        } else {
          result.failed += 1;
          opts.log?.warn({ err, party, event: opts.event }, "push delivery failed");
        }
      }
    }
  }
  return result;
}

export async function unsubscribePush(store: PushStore, party: string, endpoint: string): Promise<boolean> {
  return store.deleteSubscription(party, endpoint);
}

export function vapidPublicKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.VAPID_PUBLIC_KEY?.trim() || null;
}

/**
 * Real sender backed by web-push. Returns null when VAPID keys are absent so
 * the API still boots (push is then simply disabled, same as an unconfigured
 * SMS provider only for delivery, not for recording events).
 */
export function webPushSenderFromEnv(env: NodeJS.ProcessEnv = process.env): PushSender | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  if (!publicKey || !privateKey) return null;
  const subject = env.VAPID_SUBJECT?.trim() || "mailto:ops@harvestlock.example";
  webpush.setVapidDetails(subject, publicKey, privateKey);
  return {
    async send(subscription, payload) {
      await webpush.sendNotification(
        { endpoint: subscription.endpoint, keys: subscription.keys },
        JSON.stringify(payload),
      );
    },
  };
}

/**
 * Which push events a fresh status observation implies. Mirrors the key
 * events in notifications.ts; returns [] when nothing relevant changed.
 */
export function pushEventsForStatus(
  previousStatus: string | null,
  commitment: { status: string; buyer: string; cooperative: string; warehouse_operator: string },
): { event: PushEvent; parties: string[] }[] {
  if (previousStatus === commitment.status) return [];
  const parties = [commitment.buyer, commitment.warehouse_operator];
  const allParties = [commitment.buyer, commitment.cooperative, commitment.warehouse_operator];
  const out: { event: PushEvent; parties: string[] }[] = [];

  if (previousStatus === "Disputed" && commitment.status !== "Disputed") {
    out.push({ event: "dispute_resolved", parties: allParties });
  }
  switch (commitment.status) {
    case "Advance1Released":
    case "Advance2Released":
      out.push({ event: "advance_released", parties: [commitment.cooperative, commitment.buyer] });
      break;
    case "Delivered":
      out.push({ event: "delivery_confirmed", parties });
      break;
    case "Settled":
      out.push({ event: "settlement_complete", parties: allParties });
      break;
    case "Disputed":
      out.push({ event: "dispute_flagged", parties: allParties });
      break;
  }
  return out;
}
