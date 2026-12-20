/**
 * Rule-based early-warning monitor for likely defaults (issue #574).
 */

import type { DroughtRiskLevel } from "./drought.js";

export interface RiskSignals {
  contractId: string;
  buyer: string;
  cooperative: string;
  missedCheckpoint: boolean;
  unacknowledgedMessages: number;
  droughtRisk: DroughtRiskLevel;
  priorDefaults: number;
  activeDispute: boolean;
}

export type RiskTier = "low" | "elevated" | "high";

export interface RiskAssessment {
  contractId: string;
  buyer: string;
  cooperative: string;
  score: number;
  tier: RiskTier;
  reasons: string[];
}

export const SIGNAL_WEIGHTS = {
  missedCheckpoint: 35,
  unacknowledgedMessageCap: 20,
  unacknowledgedMessageEach: 10,
  droughtSevere: 25,
  droughtHigh: 15,
  priorDefaultEach: 10,
  priorDefaultCap: 20,
  activeDispute: 15,
} as const;

export function scoreCommitmentRisk(s: RiskSignals): RiskAssessment {
  let score = 0;
  const reasons: string[] = [];

  if (s.missedCheckpoint) {
    score += SIGNAL_WEIGHTS.missedCheckpoint;
    reasons.push("missed checkpoint");
  }
  if (s.unacknowledgedMessages > 0) {
    const pts = Math.min(SIGNAL_WEIGHTS.unacknowledgedMessageCap, s.unacknowledgedMessages * SIGNAL_WEIGHTS.unacknowledgedMessageEach);
    score += pts;
    reasons.push(`${s.unacknowledgedMessages} unacknowledged message(s)`);
  }
  if (s.droughtRisk === "severe") {
    score += SIGNAL_WEIGHTS.droughtSevere;
    reasons.push("severe regional drought anomaly");
  } else if (s.droughtRisk === "high") {
    score += SIGNAL_WEIGHTS.droughtHigh;
    reasons.push("high regional drought anomaly");
  }
  if (s.priorDefaults > 0) {
    const pts = Math.min(SIGNAL_WEIGHTS.priorDefaultCap, s.priorDefaults * SIGNAL_WEIGHTS.priorDefaultEach);
    score += pts;
    reasons.push(`${s.priorDefaults} prior default(s)`);
  }
  if (s.activeDispute) {
    score += SIGNAL_WEIGHTS.activeDispute;
    reasons.push("active dispute");
  }

  const clamped = Math.min(100, score);
  const tier: RiskTier = clamped >= 60 ? "high" : clamped >= 30 ? "elevated" : "low";
  return { contractId: s.contractId, buyer: s.buyer, cooperative: s.cooperative, score: clamped, tier, reasons };
}

export interface WeeklyDigest {
  generatedAt: string;
  totalEvaluated: number;
  highRisk: RiskAssessment[];
  elevatedRisk: RiskAssessment[];
  byBuyer: Record<string, RiskAssessment[]>;
}

export function buildWeeklyDigest(assessments: RiskAssessment[], nowIso = new Date().toISOString()): WeeklyDigest {
  const flagged = assessments.filter((a) => a.tier !== "low").sort((a, b) => b.score - a.score);
  const byBuyer: Record<string, RiskAssessment[]> = {};
  for (const item of flagged) {
    (byBuyer[item.buyer] ??= []).push(item);
  }
  return {
    generatedAt: nowIso,
    totalEvaluated: assessments.length,
    highRisk: flagged.filter((a) => a.tier === "high"),
    elevatedRisk: flagged.filter((a) => a.tier === "elevated"),
    byBuyer,
  };
}

export interface RiskOutcomeRecord {
  contractId: string;
  predictedTier: RiskTier;
  outcome: "Settled" | "Defaulted";
}

export function evaluateOutcomeFeedback(records: RiskOutcomeRecord[]) {
  const flagged = records.filter((r) => r.predictedTier !== "low");
  const defaults = records.filter((r) => r.outcome === "Defaulted");
  const truePositives = flagged.filter((r) => r.outcome === "Defaulted").length;
  return {
    total: records.length,
    flagged: flagged.length,
    defaults: defaults.length,
    truePositives,
    precision: flagged.length === 0 ? 0 : Number((truePositives / flagged.length).toFixed(4)),
    recall: defaults.length === 0 ? 0 : Number((truePositives / defaults.length).toFixed(4)),
  };
}
