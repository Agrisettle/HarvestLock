import { describe, it, expect } from "vitest";
import { computeStanding, RULES_V1, type StandingEventInput } from "../src/reputation/engine.js";

/**
 * Pure unit tests -- no Postgres, no Stellar network. The deterministic
 * property this pins is the engine's whole reason for existing (#568's
 * acceptance criterion: "same events always give the same score").
 */

function event(overrides: Partial<StandingEventInput>): StandingEventInput {
  return {
    id: 1,
    contractId: "CFAKE",
    eventType: "on_time_delivery",
    occurredAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("reputation/engine computeStanding", () => {
  it("scores a clean on-time delivery positively", () => {
    const result = computeStanding("GADDR", [event({ id: 1, eventType: "on_time_delivery" })]);
    expect(result.score).toBe(RULES_V1.weights.on_time_delivery);
    expect(result.onTimeDeliveryCount).toBe(1);
    expect(result.barred).toBe(false);
  });

  it("bars a buyer immediately on a single default", () => {
    const result = computeStanding("GADDR", [event({ id: 1, eventType: "buyer_default" })]);
    expect(result.barred).toBe(true);
    expect(result.barredReason).toBe("buyer_default");
    expect(result.barringEventId).toBe(1);
  });

  it("bars a cooperative only on the third forfeiture, not the first two", () => {
    const events = [1, 2].map((id) => event({ id, eventType: "cooperative_forfeiture" }));
    const afterTwo = computeStanding("GADDR", events);
    expect(afterTwo.barred).toBe(false);
    expect(afterTwo.strikeCount).toBe(2);

    const afterThree = computeStanding("GADDR", [...events, event({ id: 3, eventType: "cooperative_forfeiture" })]);
    expect(afterThree.barred).toBe(true);
    expect(afterThree.strikeCount).toBe(3);
    expect(afterThree.barringEventId).toBe(3);
  });

  it("is deterministic regardless of input order -- same set, same score", () => {
    const events = [
      event({ id: 1, eventType: "on_time_delivery", occurredAt: "2026-01-01T00:00:00.000Z" }),
      event({ id: 2, eventType: "dispute_lost", occurredAt: "2026-02-01T00:00:00.000Z" }),
      event({ id: 3, eventType: "dispute_won", occurredAt: "2026-03-01T00:00:00.000Z" }),
      event({ id: 4, eventType: "cancellation", occurredAt: "2026-04-01T00:00:00.000Z" }),
    ];

    const forward = computeStanding("GADDR", events);
    const shuffled = computeStanding("GADDR", [events[3]!, events[0]!, events[2]!, events[1]!]);
    const reversed = computeStanding("GADDR", [...events].reverse());

    expect(shuffled).toEqual(forward);
    expect(reversed).toEqual(forward);
  });

  it("excludes a granted appeal's event from the score entirely, not just its bar", () => {
    const events = [
      event({ id: 1, eventType: "cooperative_forfeiture" }),
      event({ id: 2, eventType: "cooperative_forfeiture" }),
      event({ id: 3, eventType: "cooperative_forfeiture", appealGranted: true }),
    ];
    const result = computeStanding("GADDR", events);
    expect(result.strikeCount).toBe(2);
    expect(result.barred).toBe(false);
    expect(result.score).toBe(RULES_V1.weights.cooperative_forfeiture * 2);
  });

  it("every weighted event type contributes exactly its configured weight", () => {
    const types: StandingEventInput["eventType"][] = [
      "buyer_default",
      "cooperative_forfeiture",
      "on_time_delivery",
      "dispute_won",
      "dispute_lost",
      "cancellation",
    ];
    for (const eventType of types) {
      const result = computeStanding("GADDR", [event({ id: 1, eventType })]);
      expect(result.score).toBe(RULES_V1.weights[eventType]);
    }
  });

  it("an address with no events scores zero and is never barred", () => {
    const result = computeStanding("GADDR", []);
    expect(result).toMatchObject({ score: 0, strikeCount: 0, barred: false, barredReason: null });
  });
});
