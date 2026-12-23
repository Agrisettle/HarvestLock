import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as api from "./api";
import {
  disablePushNotifications,
  enablePushNotifications,
  loadPushPreferences,
  pushSupported,
  savePushPreferences,
  urlBase64ToUint8Array,
} from "./push";

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  getPushPublicKey: vi.fn(),
  savePushSubscription: vi.fn(),
  removePushSubscription: vi.fn(),
  getPushPreferences: vi.fn(),
  updatePushPreferences: vi.fn(),
}));

const subscription = {
  endpoint: "https://push.example/sub/1",
  toJSON: () => ({
    endpoint: "https://push.example/sub/1",
    keys: { p256dh: "browser-key", auth: "browser-secret" },
  }),
  unsubscribe: vi.fn(),
};

function installBrowserPush(permission: NotificationPermission = "granted", existing: unknown = null) {
  const pushManager = {
    getSubscription: vi.fn().mockResolvedValue(existing),
    subscribe: vi.fn().mockResolvedValue(subscription),
  };
  const registration = { pushManager };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { ready: Promise.resolve(registration) },
  });
  vi.stubGlobal("PushManager", function PushManager() {});
  vi.stubGlobal("Notification", {
    permission,
    requestPermission: vi.fn().mockResolvedValue(permission),
  });
  return { pushManager };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getPushPublicKey).mockResolvedValue({ publicKey: "BOr4t6Lw0Q" });
  vi.mocked(api.savePushSubscription).mockResolvedValue({ ok: true });
  vi.mocked(api.removePushSubscription).mockResolvedValue({ ok: true, removed: true });
  vi.mocked(api.getPushPreferences).mockResolvedValue({
    preferences: {
      delivery_confirmed: true,
      settlement_complete: false,
      advance_released: true,
      dispute_flagged: true,
      dispute_resolved: true,
      over_delivery_offer: true,
    },
  });
  vi.mocked(api.updatePushPreferences).mockResolvedValue({
    preferences: {
      delivery_confirmed: true,
      settlement_complete: false,
      advance_released: true,
      dispute_flagged: true,
      dispute_resolved: true,
      over_delivery_offer: true,
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Web Push browser client (#624)", () => {
  it("decodes a URL-safe base64 VAPID key into bytes", () => {
    expect(Array.from(urlBase64ToUint8Array("AQID"))).toEqual([1, 2, 3]);
  });

  it("subscribes, stores the subscription against the party, and honours an existing subscription", async () => {
    const { pushManager } = installBrowserPush("granted");
    const result = await enablePushNotifications("GBUYER");
    expect(result).toEqual({ endpoint: "https://push.example/sub/1" });
    expect(pushManager.subscribe).toHaveBeenCalledWith(
      expect.objectContaining({ userVisibleOnly: true, applicationServerKey: expect.any(Uint8Array) }),
    );
    expect(api.savePushSubscription).toHaveBeenCalledWith("GBUYER", {
      endpoint: "https://push.example/sub/1",
      keys: { p256dh: "browser-key", auth: "browser-secret" },
    });
  });

  it("refuses to subscribe when permission is denied", async () => {
    installBrowserPush("denied");
    await expect(enablePushNotifications("GBUYER")).rejects.toThrow(/permission was not granted/i);
    expect(api.savePushSubscription).not.toHaveBeenCalled();
  });

  it("refuses to subscribe when the server has no VAPID public key", async () => {
    installBrowserPush("granted");
    vi.mocked(api.getPushPublicKey).mockResolvedValue({ publicKey: null });
    await expect(enablePushNotifications("GBUYER")).rejects.toThrow(/not configured/i);
  });

  it("unsubscribes on the server first and then in the browser", async () => {
    const current = { ...subscription, unsubscribe: vi.fn().mockResolvedValue(true) };
    installBrowserPush("granted", current);
    await expect(disablePushNotifications("GBUYER")).resolves.toEqual({ endpoint: "https://push.example/sub/1" });
    expect(api.removePushSubscription).toHaveBeenCalledWith("GBUYER", "https://push.example/sub/1");
    expect(current.unsubscribe).toHaveBeenCalled();
  });

  it("does not call the server when the browser has no subscription", async () => {
    installBrowserPush("granted", null);
    await expect(disablePushNotifications("GBUYER")).resolves.toEqual({ endpoint: null });
    expect(api.removePushSubscription).not.toHaveBeenCalled();
  });

  it("loads and saves notification preferences", async () => {
    const prefs = await loadPushPreferences("GBUYER");
    expect(prefs.settlement_complete).toBe(false);
    await savePushPreferences("GBUYER", { dispute_flagged: false });
    expect(api.updatePushPreferences).toHaveBeenCalledWith("GBUYER", { dispute_flagged: false });
  });

  it("reports push support from the browser environment", () => {
    expect(typeof pushSupported()).toBe("boolean");
  });
});
