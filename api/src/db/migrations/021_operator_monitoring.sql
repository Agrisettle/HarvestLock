-- Operator monitoring, drought exposure, early-warning defaults, PRD metrics,
-- and persistent dispute SLA timers (issues #573, #574, #575, #581).

CREATE TABLE rainfall_anomalies (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  region_code TEXT NOT NULL,
  region_name TEXT NOT NULL,
  period      TEXT NOT NULL,
  rainfall_mm NUMERIC NOT NULL,
  baseline_mm NUMERIC NOT NULL,
  anomaly_pct NUMERIC NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (region_code, period)
);

CREATE TABLE default_risk_outcomes (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id    TEXT NOT NULL,
  predicted_tier TEXT NOT NULL CHECK (predicted_tier IN ('low', 'elevated', 'high')),
  outcome        TEXT NOT NULL CHECK (outcome IN ('Settled', 'Defaulted')),
  recorded_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE prd_metric_snapshots (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  week_start  DATE NOT NULL UNIQUE,
  metrics     JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE dispute_sla_timers (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id       TEXT NOT NULL,
  stage             TEXT NOT NULL CHECK (stage IN ('response', 'evidence', 'ruling')),
  responsible_party TEXT NOT NULL,
  started_at_ms     BIGINT NOT NULL,
  due_at_ms         BIGINT NOT NULL,
  reminder_sent_at_ms BIGINT,
  escalated_at_ms   BIGINT,
  resolved_at_ms    BIGINT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX dispute_sla_open_idx ON dispute_sla_timers (due_at_ms) WHERE resolved_at_ms IS NULL;
