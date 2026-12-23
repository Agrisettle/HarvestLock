-- Contract event indexer (#539) and event-sourced commitments projection (#540).
-- `contract_events` is the durable append-only log. `indexer_*` tables track
-- which contracts are followed, how far each has been read, and any ledger
-- ranges the RPC no longer retained. Projection state is rebuilt from the log.

CREATE TABLE IF NOT EXISTS indexer_contracts (
  contract_id     TEXT PRIMARY KEY,
  kind            TEXT NOT NULL CHECK (kind IN ('escrow', 'factory')),
  discovered_from TEXT,
  added_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS indexer_cursors (
  contract_id TEXT PRIMARY KEY REFERENCES indexer_contracts (contract_id),
  last_ledger BIGINT NOT NULL,
  cursor      TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS indexer_gaps (
  contract_id TEXT NOT NULL REFERENCES indexer_contracts (contract_id),
  from_ledger BIGINT NOT NULL,
  to_ledger   BIGINT NOT NULL,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (contract_id, from_ledger)
);

CREATE TABLE IF NOT EXISTS contract_events (
  id              BIGSERIAL PRIMARY KEY,
  contract_id     TEXT NOT NULL,
  event_id        TEXT NOT NULL,
  ledger          BIGINT NOT NULL,
  tx_hash         TEXT NOT NULL,
  event_index     INTEGER NOT NULL,
  topic           JSONB NOT NULL,
  event_name      TEXT NOT NULL,
  decoded_body    JSONB NOT NULL,
  raw_topics      TEXT[] NOT NULL DEFAULT '{}',
  raw_data        TEXT NOT NULL DEFAULT '',
  ledger_closed_at TIMESTAMPTZ,
  ingested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tx_hash, event_index)
);

CREATE INDEX IF NOT EXISTS contract_events_contract_idx ON contract_events (contract_id, ledger, event_index);
CREATE INDEX IF NOT EXISTS contract_events_name_idx ON contract_events (event_name, ledger);

CREATE TABLE IF NOT EXISTS event_ingest_status (
  id                  SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  last_indexed_ledger BIGINT,
  latest_ledger       BIGINT,
  last_run_at         TIMESTAMPTZ,
  last_error          TEXT
);
