CREATE TABLE recovery_requests (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cooperative_address   TEXT NOT NULL,
  current_lead_address  TEXT NOT NOT NULL,
  replacement_lead_address TEXT,
  requested_by_profile  TEXT,
  requester_phone       TEXT,
  quorum                INTEGER NOT NULL CHECK (quorum >= 1),
  timelock_until        TIMESTAMPTZ NOT NULL,
  status                TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending','vetoed','ready','completed','expired')),
  veto_reason           TEXT,
  final_xdr             TEXT,
  tx_hash               TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX recovery_requests_status_idx ON recovery_requests(status, timelock_until);

CREATE TABLE recovery_guardians (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id        UUID NOT NULL REFERENCES recovery_requests(id) ON DELETE CASCADE,
  guardian_address  TEXT NOT NULL,
  phone_number      TEXT,
  UNIQUE(request_id, guardian_address)
);

CREATE TABLE recovery_approvals (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id   UUID NOT NULL REFERENCES recovery_requests(id) ON DELETE CASCADE,
  guardian_address TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('approve','veto')),
  profile_id   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(request_id, guardian_address)
);

CREATE INDEX recovery_approvals_request_idx ON recovery_approvals(request_id);

CREATE TABLE recovery_notifications (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id     UUID REFERENCES recovery_requests(id) ON DELETE CASCADE,
  recipient_phone TEXT NOT NULL,
  body           TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending','sent','failed','skipped')),
  attempts       INTEGER NOT NULL DEFAULT 0,
  provider       TEXT,
  provider_message_id TEXT,
  last_error     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at        TIMESTAMPTZ
);

CREATE INDEX recovery_notifications_pending_idx
  ON recovery_notifications(status, created_at) WHERE status IN ('pending','failed');

CREATE TRIGGER recovery_requests_updated_at
  BEFORE UPDATE ON recovery_requests
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
