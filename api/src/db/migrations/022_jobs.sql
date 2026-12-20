-- Durable background jobs (issue #588). The web process used to run
-- background work as scripts or intervals, which lose work on every
-- deploy. A job row survives restarts: a worker claims it with a lease,
-- and if the worker dies mid-run the lease expires and another worker
-- picks the job up again. See docs/job-queue.md.
CREATE TABLE jobs (
  id               BIGSERIAL PRIMARY KEY,
  name             TEXT NOT NULL CHECK (name ~ '^[a-z][a-z0-9_.-]{0,99}$'),
  payload          JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- queued: waiting for run_at. running: claimed, lease_expires_at set.
  -- succeeded: done. dead: out of attempts, kept for the operator to
  -- inspect and retry (the dead-letter state).
  status           TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'dead')),
  attempts         INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts     INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 100),
  run_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_by        TEXT,
  lease_expires_at TIMESTAMPTZ,
  last_error       TEXT,
  -- Optional: at most one job per key, ever. Recurring schedules use
  -- '<name>:<period start>' so several workers enqueue each run once.
  dedupe_key       TEXT UNIQUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at      TIMESTAMPTZ,
  CHECK ((status = 'running') = (lease_expires_at IS NOT NULL))
);

-- The claim query's two shapes: due queued jobs, and running jobs whose
-- lease ran out.
CREATE INDEX jobs_due_idx ON jobs (run_at) WHERE status = 'queued';
CREATE INDEX jobs_lease_idx ON jobs (lease_expires_at) WHERE status = 'running';
CREATE INDEX jobs_dead_idx ON jobs (updated_at) WHERE status = 'dead';
