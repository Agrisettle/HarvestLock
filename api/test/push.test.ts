import { describe, it, expect, vi } from "vitest";
import {
  DEFAULT_PUSH_PREFERENCES,
  buildPushPayload,
  dispatchPushEvent,
  normalizePreferences,
  pushEventsForStatus,
  shouldDeliver,
  unsubscribePush,
  validateSubscriptionInput,
  PushValidationError,
  type PushPreferences,
  type PushSender,
  type PushStore,
  type PushSubscriptionRecord,
} from "../src/push.js";

class MemoryPushStore implements PushStore {
  subs = new Map<string, PushSubscriptionRecord[]>();
  prefs = new Map<string, Partial<PushPreferences>>();

  async listSubscriptions(party: string) {
    return this.subs.get(party) ?? [];
  }
  async getPreferences(party: string) {
    return normalizePreferences(this.prefs.get(party));
  }
  async deleteSubscription(party: string, endpoint: string) {
    const list = this.subs.get(party) ?? [];
    const next = list.filter((s) => s.endpoint !== endpoint);
    this.subs.set(party, next);
    return next.length !== list.length;
  }
}

const sub = (endpoint: string): PushSubscriptionRecord => ({
  party: "GBUYER",
  endpoint,
  keys: { p256dh: "p", auth: "a" },
});

describe("web push (#624)", () => {
  it("validates a browser subscription shape", () => {
    expect(
      validateSubscriptionInput({
        party: "GBUYER",
        subscription: { endpoint: "https://push.example/abc", keys: { p256dh: "key", auth: "secret" } },
      }),
    ).toEqual({ party: "GBUYER", endpoint: "https://push.example/abc", keys: { p256dh: "key", auth: "secret" } });
    expect(() => validateSubscriptionInput({ party: "GBUYER", subscription: { endpoint: "http://insecure", keys: {} } })).toThrow(
      PushValidationError,
    );
    expect(() => validateSubscriptionInput({ subscription: {} })).toThrow(/party is required/);
  });

  it("normalizes missing preferences to all-enabled defaults", () => {
    expect(normalizePreferences(undefined)).toEqual(DEFAULT_PUSH_PREFERENCES);
    expect(normalizePreferences({ dispute_flagged: false })).toEqual({ ...DEFAULT_PUSH_PREFERENCES, dispute_flagged: false });
    expect(shouldDeliver(normalizePreferences({ settlement_complete: false }), "settlement_complete")).toBe(false);
    expect(shouldDeliver(normalizePreferences({ settlement_complete: false }), "delivery_confirmed")).toBe(true);
  });

  it("builds a payload for each event with a contract link", () => {
    const payload = buildPushPayload("delivery_confirmed", { contractId: "CDJGUBCZIDNNWXW2I5PQ6" });
    expect(payload.title).toBe("Delivery confirmed");
    expect(payload.url).toContain(encodeURIComponent("CDJGUBCZIDNNWXW2I5PQ6"));
    expect(payload.event).toBe("delivery_confirmed");
  });

  it("delivers only to parties who have the event enabled and removes gone subscriptions", async () => {
    const store = new MemoryPushStore();
    store.subs.set("GBUYER", [sub("https://push.example/buyer")]);
    store.subs.set("GOPERATOR", [sub("https://push.example/op")]);
    store.prefs.set("GOPERATOR", { delivery_confirmed: false });

    const sender: PushSender = { send: vi.fn().mockRejectedValue(Object.assign(new Error("gone"), { statusCode: 410 })) };
    const result = await dispatchPushEvent({
      store,
      sender,
      event: "delivery_confirmed",
      parties: ["GBUYER", "GOPERATOR", "GBUYER"],
      contractId: "CABC",
    });

    expect(result.skippedByPreference).toBe(1);
    expect(result.removedExpired).toBe(1);
    expect(store.subs.get("GBUYER")).toEqual([]);
    expect(sender.send).toHaveBeenCalledTimes(1);
  });

  it("counts a successful delivery and supports explicit unsubscribe", async () => {
    const store = new MemoryPushStore();
    store.subs.set("GBUYER", [sub("https://push.example/buyer")]);
    const sender: PushSender = { send: vi.fn().mockResolvedValue(undefined) };

    const result = await dispatchPushEvent({ store, sender, event: "settlement_complete", parties: ["GBUYER"] });
    expect(result).toEqual({ sent: 1, skippedByPreference: 0, removedExpired: 0, failed: 0 });

    expect(await unsubscribePush(store, "GBUYER", "https://push.example/buyer")).toBe(true);
    expect(await store.listSubscriptions("GBUYER")).toEqual([]);
    expect(await unsubscribePush(store, "GBUYER", "https://push.example/missing")).toBe(false);
  });

  it("maps status transitions to the events buyers and operators care about", () => {
    const party = { buyer: "GBUYER", cooperative: "GCOOP", warehouse_operator: "GOP" };
    expect(pushEventsForStatus("ReadyForDelivery", { ...party, status: "Delivered" })).toEqual([
      { event: "delivery_confirmed", parties: ["GBUYER", "GOP"] },
    ]);
    expect(pushEventsForStatus("Delivered", { ...party, status: "Settled" })).toEqual([
      { event: "settlement_complete", parties: ["GBUYER", "GCOOP", "GOP"] },
    ]);
    expect(pushEventsForStatus("Disputed", { ...party, status: "Locked" })[0]).toEqual({
      event: "dispute_resolved",
      parties: ["GBUYER", "GCOOP", "GOP"],
    });
    expect(pushEventsForStatus("Locked", { ...party, status: "Locked" })).toEqual([]);
  });
});
