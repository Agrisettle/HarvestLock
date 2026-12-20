-- #608: per-party calendar (ICS) feeds. Only a SHA-256 of the 32-byte random
-- token is stored; the token itself is shown once at creation and is never
-- logged. Revocation is a soft delete so a revoked URL keeps returning 404.
CREATE TABLE calendar_feeds (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  party       TEXT NOT NULL,
  token_hash  TEXT NOT NULL UNIQUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at  TIMESTAMPTZ
);
CREATE INDEX calendar_feeds_party_idx ON calendar_feeds (party) WHERE revoked_at IS NULL;

-- Remembers each event's last start time so SEQUENCE can be incremented when
-- a deadline moves, which is what makes calendar clients update the event.
CREATE TABLE calendar_feed_events (
  feed_id     UUID NOT NULL REFERENCES calendar_feeds (id) ON DELETE CASCADE,
  uid         TEXT NOT NULL,
  dtstart     BIGINT NOT NULL,
  sequence    INTEGER NOT NULL DEFAULT 0,
  cancelled   BOOLEAN NOT NULL DEFAULT false,
  changed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (feed_id, uid)
);

-- #605: server-side commitment wizard drafts. The random UUID is the
-- capability to read/update a draft; there is deliberately no list-by-owner
-- route, so drafts are not discoverable from a public key.
CREATE TABLE commitment_drafts (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner       TEXT NOT NULL,
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX commitment_drafts_owner_idx ON commitment_drafts (owner);
