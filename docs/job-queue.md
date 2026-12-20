# Background job queue (issue #588)

The indexer, scheduler, keeper, SMS, webhooks and reconciliation all need
retries, scheduling and visibility. Running them as ad-hoc scripts or
intervals loses work on every deploy. The API now has a durable queue in
Postgres, and a worker process separate from the web service.

## Design

- **No new service or dependency.** Jobs are rows in `jobs`
  (migration 019). Workers claim them with `SELECT … FOR UPDATE SKIP LOCKED`,
  so any number of workers share one queue and never take the same job
  twice. (pg-boss and graphile-worker do the same; at this size their extra
  machinery isn't needed.)
- **Leases, not locks held open.** A claim sets `lease_expires_at`. While
  the handler runs, the worker renews the lease every third of its length
  (`JOB_LEASE_SECONDS`, default 300). If the worker dies mid-run (deploy,
  crash, OOM kill), the renewals stop, the lease expires, and the next
  claim takes the job. Nothing is lost, and nothing needs a "recover stuck
  jobs" script.
- **Fenced outcomes.** Completing or failing a job checks `locked_by`, so a
  worker that lost its lease can't overwrite the result of the worker that
  took over.
- **Every claim is an attempt.** A job that keeps killing its worker still
  runs out of attempts and lands in the dead-letter state, instead of
  looping forever.
- **Retries with backoff.** A thrown error requeues the job after
  30 s × 2^(attempt − 1), capped at an hour, with ±20% jitter. After
  `max_attempts` (default 5) the job is `dead` and keeps its last error.
- **Recurring jobs.** A schedule enqueues one job per period with the dedupe
  key `<name>:<period start>`. Every worker may try; the unique key means
  each run is created once.

States: `queued` → `running` → `succeeded`, or back to `queued` (retry), or
`dead`. Succeeded jobs are pruned after 14 days by `jobs.prune`. Dead jobs
are kept.

## Jobs

| Job | Schedule | When |
|---|---|---|
| `payouts.run` | every `PAYOUTS_EVERY_MINUTES` (5) | `SDP_MODE` isn't `off` |
| `payouts.reconcile` | daily | `SDP_MODE` isn't `off` |
| `maintenance.nightly` | daily, 3 attempts | `RECEIPT_SECRET` and `ANCHOR_TESTNET_SECRET` are both set |
| `jobs.prune` | daily | always |

Handlers are in `src/jobs/handlers.ts`. The one-off scripts
(`npm run payouts -- run|reconcile`, `src/nightly.ts`) call the same
functions, so running by hand and running from the queue behave alike.
Unconfigured jobs aren't scheduled at all: they would only fail every day
and fill the dead-letter list.

Adding a job means two things:

1. a handler in `JOB_HANDLERS`, an async function that throws to retry;
2. either a schedule in `schedulesFromEnv`, or an `enqueue(name, payload)`
   call where the work arises.

Handlers must be safe to run twice. A worker can die after the work
succeeds but before the job is marked done, and the job then runs again.

## Running it

- Locally: `npm run worker`.
- Deployed: the `harvestlock-worker` service in `render.yaml`
  (`npm run worker:prod`), with its own environment.
- Render has no free plan for background workers, so it is `starter`.
- Scale it with `numInstances` or `JOB_CONCURRENCY` (jobs at once per
  worker, default 2), independently of the API.

On `SIGTERM` the worker stops claiming, signals running handlers through
`AbortSignal`, and waits `JOB_SHUTDOWN_GRACE_SECONDS` (default 25; keep it
under the host's shutdown timeout). Any job still running after that keeps
its lease until it expires, and is then retried by another worker.

## Operator view

Operator key only (`x-operator-key`):

- `GET /v1/admin/jobs/summary`: counts per job and status, with the oldest
  unfinished one.
- `GET /v1/admin/jobs?status=dead&name=&limit=`: jobs, dead ones by default,
  most recently updated first, with `lastError` and `payload`.
- `POST /v1/admin/jobs/:id/retry`: puts a dead job back on the queue with
  fresh attempts.

There's no screen for this yet; the Postman collection's "Background jobs"
folder has the three requests.

## Not moved onto the queue yet

The SMS sends triggered by status changes (`src/notifications.ts`) still
happen in the request that observes the change. Nothing else runs on an
interval inside the web process. Moving the SMS sends here is the next
step: it adds retries for a failed gateway call.
