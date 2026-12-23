-- Organisations, team roles, invites, audit log (#558) and scoped API keys (#553)

CREATE TABLE IF NOT EXISTS organisations (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  owner_address TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS org_members (
  org_id         TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  wallet_address TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('viewer', 'drafter', 'approver', 'admin')),
  invited_by     TEXT,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'revoked')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, wallet_address)
);

CREATE INDEX IF NOT EXISTS idx_org_members_wallet ON org_members (wallet_address);

CREATE TABLE IF NOT EXISTS org_invites (
  id             TEXT PRIMARY KEY,
  org_id         TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  wallet_address TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('viewer', 'drafter', 'approver', 'admin')),
  invited_by     TEXT NOT NULL,
  token          TEXT NOT NULL UNIQUE,
  expires_at     TIMESTAMPTZ NOT NULL,
  accepted_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS org_audit_log (
  id            BIGSERIAL PRIMARY KEY,
  org_id        TEXT NOT NULL,
  acting_member TEXT NOT NULL,
  action        TEXT NOT NULL,
  target        TEXT,
  metadata      JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_org_audit_log_org_id ON org_audit_log (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS api_keys (
  id           TEXT PRIMARY KEY,
  org_id       TEXT NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  key_prefix   TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  scopes       TEXT[] NOT NULL,
  created_by   TEXT NOT NULL,
  expires_at   TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_api_keys_org_id ON api_keys (org_id);
