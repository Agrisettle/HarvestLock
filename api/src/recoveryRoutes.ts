import type { FastifyInstance } from "fastify";
import type { SmsProvider } from "./sms/provider.js";
import { normalizeNigerianPhone } from "./sms/provider.js";
import { pool } from "./db/pool.js";
import {
  approveRecoveryRequest,
  createRecoveryRequest,
  getRecoveryRequest,
  vetoRecoveryRequest,
  listDueRecoveryRequests,
  markRecoveryCompleted,
  type RecoveryGuardian,
} from "./db/recoveryRequests.js";
import { appendAuditEvent } from "./audit.js";

export interface RecoveryRouteOptions {
  smsProvider: SmsProvider;
  submitFinalXdr?: (xdr: string) => Promise<{ hash: string }>;
  now?: () => Date;
}

async function queueNotification(requestId: string, phone: string | null, body: string): Promise<void> {
  if (!phone) return;
  await pool.query(
    "INSERT INTO recovery_notifications(request_id,recipient_phone,body) VALUES($1,$2,$3)",
    [requestId, phone, body],
  );
}

export async function deliverRecoveryNotifications(provider: SmsProvider, limit = 50): Promise<number> {
  const { rows } = await pool.query<{ id: string; recipient_phone: string; body: string }>(
    `SELECT id,recipient_phone,body FROM recovery_notifications
     WHERE status='pending' OR (status='failed' AND attempts<5)
     ORDER BY created_at LIMIT $1`,
    [limit],
  );
  let sent = 0;
  for (const msg of rows) {
    await pool.query("UPDATE recovery_notifications SET attempts=attempts+1,status='pending' WHERE id=$1", [msg.id]);
    const phone = normalizeNigerianPhone(msg.recipient_phone);
    if (!phone) {
      await pool.query("UPDATE recovery_notifications SET status='skipped',last_error='invalid phone number' WHERE id=$1", [msg.id]);
      continue;
    }
    try {
      const result = await provider.send(phone, msg.body);
      await pool.query(
        "UPDATE recovery_notifications SET status='sent',provider=$2,provider_message_id=$3,sent_at=now() WHERE id=$1",
        [msg.id, provider.name, result.messageId],
      );
      sent++;
    } catch (err) {
      await pool.query(
        "UPDATE recovery_notifications SET status='failed',provider=$2,last_error=$3 WHERE id=$1",
        [msg.id, provider.name, err instanceof Error ? err.message : String(err)],
      );
    }
  }
  return sent;
}

export async function processRecoveryTimeLocks(opts: RecoveryRouteOptions): Promise<number> {
  const due = await listDueRecoveryRequests(opts.now?.() ?? new Date());
  let completed = 0;
  for (const request of due) {
    if (!request.finalXdr || !opts.submitFinalXdr) continue;
    try {
      const result = await opts.submitFinalXdr(request.finalXdr);
      await markRecoveryCompleted(request.id, result.hash);
      completed++;
    } catch {
      // A failed chain submit remains pending for the next keeper pass.
    }
  }
  return completed;
}

export const processRecoveryKeeper = processRecoveryTimeLocks;
export const recoveryRequestRoutes = recoveryRoutes;

export async function recoveryRoutes(app: FastifyInstance, opts: RecoveryRouteOptions): Promise<void> {
  async function auditRecoveryStep(action: "started" | "approved" | "vetoed", requestId: string, actor: string) {
    await appendAuditEvent({
      actor,
      route: `recovery.request.${action}`,
      contract: null,
      request_hash: requestId,
      result: 200,
      occurred: new Date().toISOString(),
    });
  }
  app.post<{ Body: {
    cooperativeAddress: string;
    cooperative?: string;
    currentLeadAddress: string;
    currentLead?: string;
    replacementLeadAddress?: string;
    replacementLead?: string;
    requestedByProfile?: string;
    requesterPhone?: string;
    guardians: RecoveryGuardian[];
    quorum: number;
    timelockSeconds?: number;
    timelockSecs?: number;
    finalXdr?: string;
  } }>("/recovery-requests", async (req, reply) => {
    const b = req.body;
    if (!b || typeof b !== "object") return reply.code(400).send({ error: "invalid recovery request" });
    const cooperativeAddress = b.cooperativeAddress ?? b.cooperative;
    const currentLeadAddress = b.currentLeadAddress ?? b.currentLead;
    if (!cooperativeAddress || !currentLeadAddress) {
      return reply.code(400).send({ error: "cooperativeAddress and currentLeadAddress are required" });
    }
    const guardianInput = Array.isArray(b.guardians) ? b.guardians : [];
    const guardians = guardianInput
      .filter((g) => g && typeof g.guardianAddress === "string")
      .map((g) => ({
        guardianAddress: g.guardianAddress,
        phoneNumber: typeof g.phoneNumber === "string" ? g.phoneNumber : null,
      }));
    if (!guardians.length) return reply.code(400).send({ error: "guardians must contain at least one guardian" });
    const request = await createRecoveryRequest({
      cooperativeAddress,
      currentLeadAddress,
      replacementLeadAddress: b.replacementLeadAddress ?? b.replacementLead,
      requestedByProfile: b.requestedByProfile,
      requesterPhone: b.requesterPhone,
      guardians,
      quorum: b.quorum,
      timelockSeconds: b.timelockSeconds ?? b.timelockSecs ?? 300,
      finalXdr: b.finalXdr,
    });
    const body = `Recovery started for cooperative ${request.cooperativeAddress}. Quorum ${request.quorum}; available after ${request.timelockUntil}.`;
    for (const guardian of guardians) await queueNotification(request.id, guardian.phoneNumber, body);
    await queueNotification(request.id, request.requesterPhone, body);
    await deliverRecoveryNotifications(opts.smsProvider, guardians.length + 1);
    await auditRecoveryStep("started", request.id, b.requestedByProfile ?? "profile:unknown");
    return reply.code(201).send(request);
  });

  app.post<{ Params: { id: string }; Body: { guardianAddress: string; guardian?: string; profileId?: string } }>(
    "/recovery-requests/:id/approve",
    async (req, reply) => {
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return reply.code(400).send({ error: "invalid recovery request id" });
      const guardianAddress = req.body.guardianAddress ?? req.body.guardian;
      if (!guardianAddress) return reply.code(400).send({ error: "guardianAddress is required" });
      const result = await approveRecoveryRequest(req.params.id, guardianAddress, req.body.profileId);
      if (result.outcome === "not_found") return reply.code(404).send({ error: "recovery request not found" });
      await queueNotification(result.request.id, result.request.requesterPhone,
        `Recovery approval received from ${guardianAddress}. ${result.request.approvalCount}/${result.request.quorum} approvals.`);
      for (const guardian of result.request.guardians) await queueNotification(result.request.id, guardian.phoneNumber,
        `Recovery approval received. ${result.request.approvalCount}/${result.request.quorum} approvals.`);
      await deliverRecoveryNotifications(opts.smsProvider);
      await auditRecoveryStep("approved", result.request.id, guardianAddress);
      if (result.outcome === "duplicate") return reply.code(409).send(result.request);
      return result.request;
    },
  );

  app.post<{ Params: { id: string }; Body: { guardianAddress: string; guardian?: string; profileId?: string; reason?: string } }>(
    "/recovery-requests/:id/veto",
    async (req, reply) => {
      if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return reply.code(400).send({ error: "invalid recovery request id" });
      const guardianAddress = req.body.guardianAddress ?? req.body.guardian;
      if (!guardianAddress) return reply.code(400).send({ error: "guardianAddress is required" });
      const request = await vetoRecoveryRequest(req.params.id, guardianAddress, req.body.profileId, req.body.reason);
      if (!request) return reply.code(404).send({ error: "recovery request not found" });
      await queueNotification(request.id, request.requesterPhone, `Recovery request ${request.id} was vetoed.`);
      for (const guardian of request.guardians) await queueNotification(request.id, guardian.phoneNumber,
        `Recovery request ${request.id} was vetoed.`);
      await deliverRecoveryNotifications(opts.smsProvider);
      await auditRecoveryStep("vetoed", request.id, guardianAddress);
      return request;
    },
  );

  app.get<{ Params: { id: string } }>("/recovery-requests/:id", async (req, reply) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return reply.code(400).send({ error: "invalid recovery request id" });
    const request = await getRecoveryRequest(req.params.id);
    if (!request) return reply.code(404).send({ error: "recovery request not found" });
    return request;
  });

  // Readable aliases keep the API intuitive for PWA and integrations.
  app.post("/recovery/requests", async (req, reply) => {
    return app.inject({ method: "POST", url: "/recovery-requests", payload: req.body as object });
  });
  app.get<{ Params: { id: string } }>("/recovery/requests/:id/status", async (req, reply) => {
    const request = await getRecoveryRequest(req.params.id);
    if (!request) return reply.code(404).send({ error: "recovery request not found" });
    return { id: request.id, status: request.status, quorum: request.quorum, approvalCount: request.approvalCount,
      vetoCount: request.vetoCount, timelockUntil: request.timelockUntil };
  });
}
