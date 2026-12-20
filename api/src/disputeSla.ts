/**
 * Dispute SLA timers and escalation notifications (issue #581).
 * Timers are persisted with explicit `dueAtMs` timestamps so they survive
 * process restarts and can be evaluated deterministically with a fake clock.
 */

export type DisputeStage = "response" | "evidence" | "ruling";

export const STAGE_SLA_MS: Record<DisputeStage, number> = {
  response: 24 * 60 * 60 * 1000,
  evidence: 72 * 60 * 60 * 1000,
  ruling: 7 * 24 * 60 * 60 * 1000,
};

export const REMINDER_LEAD_MS = 6 * 60 * 60 * 1000;

export interface DisputeSlaTimer {
  id: string;
  contractId: string;
  stage: DisputeStage;
  responsibleParty: string;
  startedAtMs: number;
  dueAtMs: number;
  reminderSentAtMs: number | null;
  escalatedAtMs: number | null;
  resolvedAtMs: number | null;
}

export interface SlaAction {
  timerId: string;
  contractId: string;
  stage: DisputeStage;
  kind: "reminder" | "escalation";
  target: string;
  atMs: number;
}

export function createSlaTimer(
  id: string,
  contractId: string,
  stage: DisputeStage,
  responsibleParty: string,
  nowMs: number,
): DisputeSlaTimer {
  return {
    id,
    contractId,
    stage,
    responsibleParty,
    startedAtMs: nowMs,
    dueAtMs: nowMs + STAGE_SLA_MS[stage],
    reminderSentAtMs: null,
    escalatedAtMs: null,
    resolvedAtMs: null,
  };
}

/**
 * Evaluates persisted SLA timers at `nowMs` (supports fake clocks and
 * restart recovery). Emits at most one reminder and one escalation per timer.
 */
export function evaluateSlaTimers(timers: DisputeSlaTimer[], nowMs: number): SlaAction[] {
  const actions: SlaAction[] = [];
  for (const t of timers) {
    if (t.resolvedAtMs !== null) continue;
    if (t.escalatedAtMs === null && nowMs >= t.dueAtMs) {
      actions.push({
        timerId: t.id,
        contractId: t.contractId,
        stage: t.stage,
        kind: "escalation",
        target: t.stage === "ruling" ? "operator" : "arbitration",
        atMs: nowMs,
      });
      continue;
    }
    if (t.reminderSentAtMs === null && nowMs >= t.dueAtMs - REMINDER_LEAD_MS) {
      actions.push({
        timerId: t.id,
        contractId: t.contractId,
        stage: t.stage,
        kind: "reminder",
        target: t.responsibleParty,
        atMs: nowMs,
      });
    }
  }
  return actions;
}
