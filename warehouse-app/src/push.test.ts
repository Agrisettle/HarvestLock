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
  endpoint: "https://push.example/op/1",
  toJSON: () => ({
    endpoint: "https://push.example/op/1",
    keys: { p256dh: "browser-key", auth: "browser-secret" },
  }),
  unsubscribe: vi.fn(),
};

function installBrowserPush(permission: NotificationPermission = "granted", existing: unknown = null) {
  const pushManager = {
    getSubscription: vi.fn().mockResolvedValue(existing),
    subscribe: vi.fn().mockResolvedValue(subscription),
  };
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { ready: Promise.resolve({ pushManager }) },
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
      settlement_complete: true,
      advance_released: true,
      dispute_flagged: false,
      dispute_resolved: true,
      over_delivery_offer: true,
    },
  });
  vi.mocked(api.updatePushPreferences).mockResolvedValue({
    preferences: {
      delivery_confirmed: true,
      settlement_complete: true,
      advance_released: true,
      dispute_flagged: false,
      dispute_resolved: true,
      over_delivery_offer: true,
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Web Push browser client for operators (#624)", () => {
  it("decodes a URL-safe base64 VAPID key", () => {
    expect(Array.from(urlBase64ToUint8Array("AQID"))).toEqual([1, 2, 3]);
  });

  it("subscribes and sends the subscription to the API", async () => {
    const { pushManager } = installBrowserPush("granted");
    await expect(enablePushNotifications("GOP")).resolves.toEqual({ endpoint: "https://push.example/op/1" });
    expect(pushManager.subscribe).toHaveBeenCalled();
    expect(api.savePushSubscription).toHaveBeenCalledWith("GOP", {
      endpoint: "https://push.example/op/1",
      keys: { p256dh: "browser-key", auth: "browser-secret" },
    });
  });

  it("unsubscribes on the server and in the browser", async () => {
    const current = { ...subscription, unsubscribe: vi.fn().mockResolvedValue(true) };
    installBrowserPush("granted", current);
    await expect(disablePushNotifications("GOP")).resolves.toEqual({ endpoint: "https://push.example/op/1" });
    expect(api.removePushSubscription).toHaveBeenCalledWith("GOP", "https://push.example/op/1");
    expect(current.unsubscribe).toHaveBeenCalled();
  });

  it("respects a denied notification permission", async () => {
    installBrowserPush("denied");
    await expect(enablePushNotifications("GOP")).rejects.toThrow(/permission was not granted/i);
  });

  it("loads and saves notification preferences", async () => {
    expect((await loadPushPreferences("GOP")).dispute_flagged).toBe(false);
    await savePushPreferences("GOP", { dispute_flagged: true });
    expect(api.updatePushPreferences).toHaveBeenCalledWith("GOP", { dispute_flagged: true });
  });

  it("reports browser support as a boolean", () => {
    expect(typeof pushSupported()).toBe("boolean");
  });
});
