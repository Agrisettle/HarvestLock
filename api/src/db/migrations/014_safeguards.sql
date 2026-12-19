CREATE TABLE rate_windows (
  bucket_key text PRIMARY KEY,
  hits integer NOT NULL,
  expires timestamptz NOT NULL
);
CREATE INDEX rate_expiry ON rate_windows(expires);
CREATE TABLE audit_events (
  id bigserial PRIMARY KEY,
  actor text NOT NULL, route text NOT NULL, contract text,
  request_hash text NOT NULL, result integer NOT NULL,
  occurred text NOT NULL, previous_hash text NOT NULL, hash text NOT NULL UNIQUE
);
CREATE TABLE audit_anchors (
  day date PRIMARY KEY, event_id bigint NOT NULL, hash text NOT NULL, tx_hash text NOT NULL
);
ALTER TABLE allocation_members ALTER COLUMN salt DROP NOT NULL;
CREATE TABLE erasure_receipts (
  member_hash text PRIMARY KEY, cooperative text NOT NULL,
  payload text NOT NULL, signature text NOT NULL, signer text NOT NULL
);
