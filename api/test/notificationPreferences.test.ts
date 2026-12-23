import { describe, expect, it } from "vitest";
import {
  isCriticalNotificationEvent,
  isWithinQuietHours,
  resolveNotificationPreference,
} from "../src/notificationPreferences.js";

describe("notificationPreferences (#549)", () => {
  it("falls back to cooperative defaults and then system defaults", () => {
    const resolved = resolveNotificationPreference({
      cooperativeDefaults: {
        cooperativeId: "coop-1",
        channel: "whatsapp",
        locale: "yo",
        quietHours: { startHour: 22, endHour: 6, utcOffsetMinutes: 0 },
      },
      eventKey: "checkpoint_marked",
      now: new Date("2026-12-21T12:00:00Z"),
    });

    expect(resolved.channel).toBe("whatsapp");
    expect(resolved.locale).toBe("yo");
    expect(resolved.suppressedByQuietHours).toBe(false);
  });

  it("lets recipient preferences override cooperative defaults", () => {
    const resolved = resolveNotificationPreference({
      recipient: {
        recipientId: "member-1",
        channel: "sms",
        locale: "ha",
        quietHours: { startHour: 21, endHour: 7, utcOffsetMinutes: 0 },
      },
      cooperativeDefaults: {
        cooperativeId: "coop-1",
        channel: "whatsapp",
        locale: "yo",
        quietHours: null,
      },
      eventKey: "delivery_confirmed",
      now: new Date("2026-12-21T23:00:00Z"),
    });

    expect(resolved.channel).toBe("sms");
    expect(resolved.locale).toBe("ha");
    expect(resolved.suppressedByQuietHours).toBe(true);
  });

  it("handles overnight and same-day quiet hours", () => {
    const overnight = { startHour: 22, endHour: 6, utcOffsetMinutes: 0 };
    expect(isWithinQuietHours(overnight, new Date("2026-12-21T23:30:00Z"))).toBe(true);
    expect(isWithinQuietHours(overnight, new Date("2026-12-21T05:59:00Z"))).toBe(true);
    expect(isWithinQuietHours(overnight, new Date("2026-12-21T06:00:00Z"))).toBe(false);

    const sameDay = { startHour: 13, endHour: 15, utcOffsetMinutes: 0 };
    expect(isWithinQuietHours(sameDay, new Date("2026-12-21T14:00:00Z"))).toBe(true);
    expect(isWithinQuietHours(sameDay, new Date("2026-12-21T16:00:00Z"))).toBe(false);
  });

  it("overrides quiet hours for critical payout and dispute alerts", () => {
    expect(isCriticalNotificationEvent("advance_released")).toBe(true);
    expect(isCriticalNotificationEvent("settlement_complete")).toBe(true);
    expect(isCriticalNotificationEvent("dispute_flagged")).toBe(true);
    expect(isCriticalNotificationEvent("dispute_resolved")).toBe(true);
    expect(isCriticalNotificationEvent("checkpoint_marked")).toBe(false);

    const payout = resolveNotificationPreference({
      recipient: {
        recipientId: "member-1",
        quietHours: { startHour: 22, endHour: 6, utcOffsetMinutes: 0 },
      },
      eventKey: "advance_released",
      now: new Date("2026-12-21T23:30:00Z"),
    });
    expect(payout.suppressedByQuietHours).toBe(false);

    const dispute = resolveNotificationPreference({
      recipient: {
        recipientId: "member-1",
        quietHours: { startHour: 22, endHour: 6, utcOffsetMinutes: 0 },
      },
      eventKey: "dispute_flagged",
      now: new Date("2026-12-21T23:30:00Z"),
    });
    expect(dispute.suppressedByQuietHours).toBe(false);
  });
});
