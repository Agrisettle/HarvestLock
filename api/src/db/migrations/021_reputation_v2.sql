-- Reputation v2 (issues #568-#571): widens standing_events into a general
-- event log a deterministic rules engine can replay (src/reputation/
-- engine.ts), adds the appeals workflow (#570), per-address profile
-- visibility (#569) and verifiable-credential revocation (#571).
--
-- standing_events keeps its existing rows and UNIQUE (contract_id,
-- event_type) constraint -- recordBuyerDefault/recordCooperativeForfeiture
-- (src/db/reputation.ts) still write 'buyer_default'/'cooperative_forfeiture'
-- exactly as before. The new event types below are additive: the v2 engine
-- (src/reputation/engine.ts) reads the whole table, old and new rows alike,
-- and recomputes a score deterministically from it; nothing here changes
-- what party_standing already holds. `detail` is a free-form JSONB bag (an
-- outcome, a dispute ID, whatever a given event type wants to carry) so
-- future event types don't need another migration just to add a column.

ALTER TABLE standing_events DROP CONSTRAINT standing_events_event_type_check;
ALTER TABLE standing_events ADD CONSTRAINT standing_events_event_type_check
  CHECK (event_type IN (
    'buyer_default',
    'cooperative_forfeiture',
    'on_time_delivery',
    'dispute_won',
    'dispute_lost',
    'cancellation'
  ));
ALTER TABLE standing_events ADD COLUMN detail JSONB NOT NULL DEFAULT '{}'::jsonb;

-- The v2 engine's own output, cached for reads the same way strike_count/
-- barred already are (see 002_reputation.sql's doc comment on why
-- party_standing is denormalized rather than replayed on every read).
-- NULL until something recomputes it -- an address with only legacy
-- (pre-v2) strikes is still fully served by the existing columns, it just
-- has no v2 score yet.
ALTER TABLE party_standing ADD COLUMN score INTEGER;
ALTER TABLE party_standing ADD COLUMN rules_version TEXT;
ALTER TABLE party_standing ADD COLUMN on_time_delivery_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE party_standing ADD COLUMN disputes_won INTEGER NOT NULL DEFAULT 0;
ALTER TABLE party_standing ADD COLUMN disputes_lost INTEGER NOT NULL DEFAULT 0;
ALTER TABLE party_standing ADD COLUMN cancellations INTEGER NOT NULL DEFAULT 0;
ALTER TABLE party_standing ADD COLUMN recomputed_at TIMESTAMPTZ;

-- One row per (address, contract_id, standing_events row) appeal. An appeal
-- always names the specific event it contests -- "this one forfeiture was
-- weather, not bad faith" -- never the address's standing as a whole, so a
-- reviewer's decision is always scoped and auditable against one event.
CREATE TABLE reputation_appeals (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  standing_event_id BIGINT NOT NULL REFERENCES standing_events(id),
  address         TEXT NOT NULL,
  evidence_note   TEXT NOT NULL,
  evidence_url    TEXT,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'granted', 'denied')),
  reviewer        TEXT,
  decision_reason TEXT,
  decided_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX reputation_appeals_address_idx ON reputation_appeals (address);
-- At most one open appeal per event -- a denied appeal can't be resubmitted
-- for the same event (the review is final), and granting an event twice is
-- meaningless since the first grant already annotates it.
CREATE UNIQUE INDEX reputation_appeals_one_pending_per_event
  ON reputation_appeals (standing_event_id) WHERE status = 'pending';

CREATE TRIGGER reputation_appeals_updated_at
  BEFORE UPDATE ON reputation_appeals
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Opt-in/opt-out for the public profile (#569). No row = the role's
-- documented default: buyers public, cooperatives private, per the issue
-- ("buyers' record public by default (configurable)"). `role` is recorded
-- explicitly because party_standing has no notion of role today, and the
-- default visibility genuinely depends on it.
CREATE TABLE profile_visibility (
  address    TEXT PRIMARY KEY,
  role       TEXT NOT NULL CHECK (role IN ('cooperative', 'buyer')),
  public     BOOLEAN NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TRIGGER profile_visibility_updated_at
  BEFORE UPDATE ON profile_visibility
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Verifiable-credential revocation (#571). A credential is a signed,
-- point-in-time export of an address's standing -- revoking means "this
-- specific issued credential is no longer good," not "redo the address's
-- score," so revocation is keyed on the credential's own id, not the
-- address.
CREATE TABLE credential_revocations (
  credential_id TEXT PRIMARY KEY,
  address       TEXT NOT NULL,
  revoked_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  reason        TEXT
);
