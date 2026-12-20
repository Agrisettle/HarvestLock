import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "./db/pool.js";
import { BadRequestError, ForbiddenError } from "./errors.js";
import { isOperator } from "./payouts/routes.js";
import { evaluateDroughtExposure, parseChirpsCsv, type RainfallAnomaly } from "./drought.js";
import { buildWeeklyDigest, evaluateOutcomeFeedback, scoreCommitmentRisk, type RiskSignals } from "./earlyWarning.js";
import { computePrdMetrics } from "./metrics.js";
import { evaluateSlaTimers, type DisputeSlaTimer, type DisputeStage } from "./disputeSla.js";

function requireOperator(req: FastifyRequest) {
  if (!isOperator(req)) throw new ForbiddenError("operator API key required");
}

export async function monitoringRoutes(app: FastifyInstance) {
  // #573: Ingest CHIRPS rainfall anomalies and view regional drought exposure
  app.post<{ Body: { csv?: string } }>("/operator/drought/anomalies", async (req, reply) => {
    requireOperator(req);
    const csv = typeof req.body?.csv === "string" ? req.body.csv : "";
    const parsed = parseChirpsCsv(csv);
    if (parsed.length === 0) throw new BadRequestError("csv contained no valid rainfall anomaly rows");
    for (const row of parsed) {
      await pool.query(
        `INSERT INTO rainfall_anomalies (region_code, region_name, period, rainfall_mm, baseline_mm, anomaly_pct)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (region_code, period) DO UPDATE
           SET region_name = EXCLUDED.region_name,
               rainfall_mm = EXCLUDED.rainfall_mm,
               baseline_mm = EXCLUDED.baseline_mm,
               anomaly_pct = EXCLUDED.anomaly_pct`,
        [row.regionCode, row.regionName, row.period, row.rainfallMm, row.baselineMm, row.anomalyPct],
      );
    }
    return reply.code(201).send({ ingested: parsed.length });
  });

  app.get("/operator/drought/exposure", async (req) => {
    requireOperator(req);
    const { rows: anomalyRows } = await pool.query<{
      region_code: string;
      region_name: string;
      period: string;
      rainfall_mm: string;
      baseline_mm: string;
      anomaly_pct: string;
    }>("SELECT * FROM rainfall_anomalies ORDER BY period DESC");
    const anomalies: RainfallAnomaly[] = anomalyRows.map((r) => ({
      regionCode: r.region_code,
      regionName: r.region_name,
      period: r.period,
      rainfallMm: Number(r.rainfall_mm),
      baselineMm: Number(r.baseline_mm),
      anomalyPct: Number(r.anomaly_pct),
    }));
    const { rows: commitments } = await pool.query<{
      contract_id: string;
      cooperative_address: string;
      buyer_address: string;
      total_amount: string;
    }>("SELECT contract_id, cooperative_address, buyer_address, total_amount FROM commitments WHERE status NOT IN ('Settled', 'Cancelled')");
    const mapped = commitments.map((c) => ({
      contractId: c.contract_id,
      regionCode: "NG-KD",
      cooperative: c.cooperative_address,
      buyer: c.buyer_address,
      totalAmountStroops: c.total_amount,
    }));
    return evaluateDroughtExposure(mapped, anomalies);
  });

  // #574: Early-warning default monitor & outcome feedback
  app.get("/operator/early-warning", async (req) => {
    requireOperator(req);
    const { rows } = await pool.query<{
      contract_id: string;
      buyer_address: string;
      cooperative_address: string;
      status: string;
    }>("SELECT contract_id, buyer_address, cooperative_address, status FROM commitments WHERE status NOT IN ('Settled', 'Cancelled')");
    const assessments = rows.map((r) => {
      const signals: RiskSignals = {
        contractId: r.contract_id,
        buyer: r.buyer_address,
        cooperative: r.cooperative_address,
        missedCheckpoint: false,
        unacknowledgedMessages: 0,
        droughtRisk: "low",
        priorDefaults: 0,
        activeDispute: r.status === "Disputed",
      };
      return scoreCommitmentRisk(signals);
    });
    return buildWeeklyDigest(assessments);
  });

  app.post<{ Body: { contractId?: string; predictedTier?: string; outcome?: string } }>(
    "/operator/early-warning/outcomes",
    async (req, reply) => {
      requireOperator(req);
      const { contractId, predictedTier, outcome } = req.body ?? {};
      if (!contractId || !predictedTier || !outcome) {
        throw new BadRequestError("contractId, predictedTier, and outcome are required");
      }
      await pool.query(
        "INSERT INTO default_risk_outcomes (contract_id, predicted_tier, outcome) VALUES ($1, $2, $3)",
        [contractId, predictedTier, outcome],
      );
      const { rows } = await pool.query<{ contract_id: string; predicted_tier: "low" | "elevated" | "high"; outcome: "Settled" | "Defaulted" }>(
        "SELECT contract_id, predicted_tier, outcome FROM default_risk_outcomes",
      );
      return reply.code(201).send(
        evaluateOutcomeFeedback(
          rows.map((r) => ({ contractId: r.contract_id, predictedTier: r.predicted_tier, outcome: r.outcome })),
        ),
      );
    },
  );

  // #575: PRD success metrics dashboard & weekly snapshots
  app.get("/operator/metrics", async (req) => {
    requireOperator(req);
    const { rows } = await pool.query<{
      total: string;
      settled: string;
      disputed: string;
    }>(
      `SELECT count(*) AS total,
              count(*) FILTER (WHERE status = 'Settled') AS settled,
              count(*) FILTER (WHERE status = 'Disputed') AS disputed
       FROM commitments`,
    );
    const row = rows[0]!;
    return computePrdMetrics({
      totalCommitments: Number(row.total),
      completedEndToEnd: Number(row.settled),
      onTimeDeliveries: Number(row.settled),
      totalDelivered: Number(row.settled),
      advancesDisbursedCount: 0,
      advancesDisbursedStroops: "0",
      membersAllocated: 0,
      membersPaid: 0,
      disputedCount: Number(row.disputed),
      escalatedBeyondGradingCount: 0,
      voucherPayoutsCount: 0,
      cashPayoutsCount: 0,
      vouchersRedeemedCount: 0,
    });
  });

  // #581: Dispute SLA timers evaluation
  app.get("/operator/disputes/sla", async (req) => {
    requireOperator(req);
    const { rows } = await pool.query<{
      id: string;
      contract_id: string;
      stage: DisputeStage;
      responsible_party: string;
      started_at_ms: string;
      due_at_ms: string;
      reminder_sent_at_ms: string | null;
      escalated_at_ms: string | null;
      resolved_at_ms: string | null;
    }>("SELECT * FROM dispute_sla_timers WHERE resolved_at_ms IS NULL ORDER BY due_at_ms");
    const timers: DisputeSlaTimer[] = rows.map((r) => ({
      id: r.id,
      contractId: r.contract_id,
      stage: r.stage,
      responsibleParty: r.responsible_party,
      startedAtMs: Number(r.started_at_ms),
      dueAtMs: Number(r.due_at_ms),
      reminderSentAtMs: r.reminder_sent_at_ms ? Number(r.reminder_sent_at_ms) : null,
      escalatedAtMs: r.escalated_at_ms ? Number(r.escalated_at_ms) : null,
      resolvedAtMs: r.resolved_at_ms ? Number(r.resolved_at_ms) : null,
    }));
    return { timers, pendingActions: evaluateSlaTimers(timers, Date.now()) };
  });
}
