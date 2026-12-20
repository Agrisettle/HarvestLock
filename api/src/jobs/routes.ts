import type { FastifyInstance } from "fastify";
import { BadRequestError, ForbiddenError, NotFoundError } from "../errors.js";
import { isOperator } from "../payouts/routes.js";
import { getJob, listJobs, retryDead, summarizeJobs, type Job } from "./queue.js";

const STATUSES = ["queued", "running", "succeeded", "dead"] as const;

export function serializeJob(j: Job) {
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  return {
    id: j.id,
    name: j.name,
    status: j.status,
    attempts: j.attempts,
    maxAttempts: j.max_attempts,
    runAt: iso(j.run_at),
    lockedBy: j.locked_by,
    leaseExpiresAt: iso(j.lease_expires_at),
    lastError: j.last_error,
    payload: j.payload,
    createdAt: iso(j.created_at),
    updatedAt: iso(j.updated_at),
    finishedAt: iso(j.finished_at),
  };
}

/**
 * The operator's view of the job queue (issue #588): counts per job and
 * status, the jobs themselves (dead ones by default), and retrying a dead
 * one. Operator key only (x-operator-key, OPERATOR_API_KEY).
 */
export async function jobRoutes(app: FastifyInstance) {
  app.addHook("onRequest", async (req) => {
    if (!isOperator(req)) throw new ForbiddenError("operator only: send x-operator-key");
  });

  app.get("/admin/jobs/summary", async () => ({ jobs: await summarizeJobs() }));

  app.get<{ Querystring: { status?: string; name?: string; limit?: string } }>("/admin/jobs", async (req) => {
    const status = req.query.status ?? "dead";
    if (!(STATUSES as readonly string[]).includes(status)) throw new BadRequestError(`status must be one of ${STATUSES.join(", ")}`);
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit)) throw new BadRequestError("limit must be an integer");
    const jobs = await listJobs({ status: status as Job["status"], name: req.query.name, limit });
    return { jobs: jobs.map(serializeJob) };
  });

  app.post<{ Params: { id: string } }>("/admin/jobs/:id/retry", async (req) => {
    if (!/^\d{1,18}$/.test(req.params.id)) throw new BadRequestError("id must be a job id");
    const job = await retryDead(req.params.id);
    if (job) return serializeJob(job);
    const existing = await getJob(req.params.id);
    if (!existing) throw new NotFoundError(`no job ${req.params.id}`);
    throw new BadRequestError(`job ${req.params.id} is ${existing.status}; only a dead job can be retried`);
  });
}
