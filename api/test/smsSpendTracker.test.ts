import { describe, expect, it, vi } from "vitest";
import { SmsSpendTracker } from "../src/sms/spendTracker.js";

describe("SmsSpendTracker (#550)", () => {
  it("aggregates spend per cooperative, commitment, and month", () => {
    const tracker = new SmsSpendTracker();
    tracker.recordReceipt({
      messageId: "m1",
      cooperativeId: "coop-1",
      commitmentId: "comm-1",
      costMinorUnits: 400,
      currency: "NGN",
      sentAt: new Date("2026-11-15T10:00:00Z"),
    });
    tracker.recordReceipt({
      messageId: "m2",
      cooperativeId: "coop-1",
      commitmentId: "comm-2",
      costMinorUnits: 600,
      currency: "NGN",
      sentAt: new Date("2026-12-01T10:00:00Z"),
    });

    expect(tracker.getCommitmentSpend("comm-1")).toBe(400);
    expect(tracker.getCooperativeSpend("coop-1")).toBe(1000);
    expect(tracker.getMonthlySpendByCooperative("coop-1")).toEqual({
      "2026-11": 400,
      "2026-12": 600,
    });
  });

  it("stops sending and alerts when hard cap is reached", () => {
    const onAlert = vi.fn();
    const tracker = new SmsSpendTracker({ onAlert });
    tracker.setCommitmentPolicy("comm-1", {
      hardCapMinorUnits: 1000,
      alertThresholdRatio: 0.8,
    });

    tracker.recordReceipt({
      messageId: "m1",
      cooperativeId: "coop-1",
      commitmentId: "comm-1",
      costMinorUnits: 850,
      currency: "NGN",
      sentAt: new Date("2026-12-21T10:00:00Z"),
    });

    expect(onAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "threshold_reached",
        commitmentId: "comm-1",
        currentSpendMinorUnits: 850,
      }),
    );

    const blocked = tracker.canSend("comm-1", "coop-1", 200);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain("hard cap");
    expect(onAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "hard_cap_reached",
        commitmentId: "comm-1",
      }),
    );
  });
});
