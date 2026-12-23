import {
  getPushPreferences,
  getPushPublicKey,
  removePushSubscription,
  savePushSubscription,
  updatePushPreferences,
  type PushPreferences,
} from "./api";

/**
 * Issue #624: browser side of Web Push for buyers. Subscription is stored on
 * the API so the server can deliver even when this tab is closed; disabling
 * removes the server record first, then unsubscribes the browser so a stale
 * endpoint can never keep receiving pushes.
 */

export function pushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    typeof Notification !== "undefined"
  );
}

export function urlBase64ToUint8Array(base64: string): Uint8Array {
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const normalized = (base64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(normalized);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

function subscriptionKeys(subscription: PushSubscription): { endpoint: string; keys: { p256dh: string; auth: string } } {
  const json = subscription.toJSON() as {
    endpoint?: string;
    keys?: { p256dh?: string; auth?: string };
  };
  const endpoint = json.endpoint ?? subscription.endpoint;
  const p256dh = json.keys?.p256dh ?? "";
  const auth = json.keys?.auth ?? "";
  if (!endpoint || !p256dh || !auth) {
    throw new Error("The browser returned an incomplete push subscription.");
  }
  return { endpoint, keys: { p256dh, auth } };
}

export async function enablePushNotifications(party: string): Promise<{ endpoint: string }> {
  if (!pushSupported()) throw new Error("Push notifications are not supported in this browser.");
  const { publicKey } = await getPushPublicKey();
  if (!publicKey) throw new Error("Web Push is not configured on this server.");

  const permission =
    Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
  if (permission !== "granted") throw new Error("Notification permission was not granted.");

  const registration = await navigator.serviceWorker.ready;
  const existing = await registration.pushManager.getSubscription();
  const subscription =
    existing ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey) as unknown as BufferSource,
    }));

  const stored = subscriptionKeys(subscription);
  await savePushSubscription(party, stored);
  return { endpoint: stored.endpoint };
}

export async function disablePushNotifications(party: string): Promise<{ endpoint: string | null }> {
  if (!pushSupported()) return { endpoint: null };
  const registration = await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.getSubscription();
  if (!subscription) return { endpoint: null };
  await removePushSubscription(party, subscription.endpoint);
  await subscription.unsubscribe();
  return { endpoint: subscription.endpoint };
}

export async function loadPushPreferences(party: string): Promise<PushPreferences> {
  return (await getPushPreferences(party)).preferences;
}

export async function savePushPreferences(
  party: string,
  preferences: Partial<PushPreferences>,
): Promise<PushPreferences> {
  return (await updatePushPreferences(party, preferences)).preferences;
}
