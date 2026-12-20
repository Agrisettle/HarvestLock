import { describe, expect, it } from "vitest";
import { classifyDroughtRisk, evaluateDroughtExposure, parseChirpsCsv } from "../src/drought.js";
import { buildWeeklyDigest, evaluateOutcomeFeedback, scoreCommitmentRisk } from "../src/earlyWarning.js";
import { computePrdMetrics } from "../src/metrics.js";
import { createSlaTimer, evaluateSlaTimers, REMINDER_LEAD_MS, STAGE_SLA_MS } from "../src/disputeSla.js";

describe("drought exposure (issue #573)", () => {
  it("parses CHIRPS rainfall CSV and flags commitments above the anomaly threshold", () => {
    const csv = [
      "region_code,region_name,period,rainfall_mm,baseline_mm",
      "NG-KD,Kaduna,2026-08,70,120",
      "NG-KN,Kano,2026-08,110,120",
    ].join("\n");
    const anomalies = parseChirpsCsv(csv);
    expect(anomalies).toHaveLength(2);
    expect(anomalies[0]!.anomalyPct).toBeCloseTo(-41.67, 2);
    expect(classifyDroughtRisk(anomalies[0]!.anomalyPct)).toEqual({ risk: "severe", alert: true });
    expect(classifyDroughtRisk(anomalies[1]!.anomalyPct)).toEqual({ risk: "low", alert: false });

    const { exposure, alerts } = evaluateDroughtExposure(
      [
        { contractId: "C1", regionCode: "NG-KD", cooperative: "GCOOP1", buyer: "GBUY1", totalAmountStroops: "1000" },
        { contractId: "C2", regionCode: "NG-KN", cooperative: "GCOOP2", buyer: "GBUY1", totalAmountStroops: "2000" },
      ],
      anomalies,
    );
    expect(exposure).toHaveLength(2);
    expect(alerts.map((a) => a.contractId)).toEqual(["C1"]);
  });
});

describe("early-warning default monitor (issue #574)", () => {
  it("scores each risk signal, builds a weekly digest, and evaluates outcome feedback", () => {
    const high = scoreCommitmentRisk({
      contractId: "C1",
      buyer: "GBUY1",
      cooperative: "GCOOP1",
      missedCheckpoint: true,
      unacknowledgedMessages: 2,
      droughtRisk: "severe",
      priorDefaults: 1,
      activeDispute: false,
    });
    expect(high.score).toBe(90);
    expect(high.tier).toBe("high");
    expect(high.reasons).toContain("missed checkpoint");

    const elevated = scoreCommitmentRisk({
      contractId: "C2",
      buyer: "GBUY1",
      cooperative: "GCOOP2",
      missedCheckpoint: false,
      unacknowledgedMessages: 0,
      droughtRisk: "high",
      priorDefaults: 0,
      activeDispute: true,
    });
    expect(elevated.score).toBe(30);
    expect(elevated.tier).toBe("elevated");

    const digest = buildWeeklyDigest([high, elevated], "2026-12-19T00:00:00Z");
    expect(digest.highRisk).toHaveLength(1);
    expect(digest.elevatedRisk).toHaveLength(1);
    expect(digest.byBuyer.GBUY1).toHaveLength(2);

    const feedback = evaluateOutcomeFeedback([
      { contractId: "C1", predictedTier: "high", outcome: "Defaulted" },
      { contractId: "C2", predictedTier: "elevated", outcome: "Settled" },
    ]);
    expect(feedback.precision).toBe(0.5);
    expect(feedback.recall).toBe(1);
  });
});

describe("PRD success metrics dashboard (issue #575)", () => {
  it("computes every PRD pilot metric with its definition", () => {
    const dashboard = computePrdMetrics(
      {
        totalCommitments: 10,
        completedEndToEnd: 6,
        onTimeDeliveries: 5,
        totalDelivered: 6,
        advancesDisbursedCount: 12,
        advancesDisbursedStroops: "500000000",
        membersAllocated: 40,
        membersPaid: 36,
        disputedCount: 2,
        escalatedBeyondGradingCount: 1,
        voucherPayoutsCount: 24,
        cashPayoutsCount: 12,
        vouchersRedeemedCount: 18,
      },
      "2026-12-19T00:00:00Z",
    );

    expect(dashboard.metrics.contractsCompletedEndToEnd.value).toBe(6);
    expect(dashboard.metrics.onTimeDeliveryRate.value).toBeCloseTo(0.8333, 4);
    expect(dashboard.metrics.memberPayoutCoverageRate.value).toBe(0.9);
    expect(dashboard.metrics.disputeRate.value).toBe(0.2);
    expect(dashboard.metrics.settledWithoutEscalationRate.value).toBeCloseTo(0.8333, 4);
    expect(dashboard.metrics.voucherShareRate.value).toBeCloseTo(0.6667, 4);
    expect(dashboard.metrics.cashShareRate.value).toBeCloseTo(0.3333, 4);
    expect(dashboard.metrics.voucherRedemptionRate.value).toBe(0.75);
    for (const entry of Object.values(dashboard.metrics)) {
      expect(entry.definition.length).toBeGreaterThan(10);
    }
  });
});

describe("dispute SLA timers (issue #581)", () => {
  it("fires reminders and escalations across simulated restarts using a fake clock", () => {
    const t0 = 1_700_000_000_000;
    const timer = createSlaTimer("t-1", "C1", "response", "GCOOP1", t0);

    // Before reminder window: no actions
    expect(evaluateSlaTimers([timer], t0 + 1000)).toEqual([]);

    // Inside reminder window (6h before dueAtMs)
    const reminderTime = timer.dueAtMs - REMINDER_LEAD_MS;
    const reminders = evaluateSlaTimers([timer], reminderTime);
    expect(reminders).toEqual([
      { timerId: "t-1", contractId: "C1", stage: "response", kind: "reminder", target: "GCOOP1", atMs: reminderTime },
    ]);

    // Persist reminderSentAtMs across a simulated restart and advance past dueAtMs
    const reloaded = { ...timer, reminderSentAtMs: reminderTime };
    const escTime = t0 + STAGE_SLA_MS.response + 1000;
    expect(evaluateSlaTimers([reloaded], escTime)).toEqual([
      { timerId: "t-1", contractId: "C1", stage: "response", kind: "escalation", target: "arbitration", atMs: escTime },
    ]);
  });
});
