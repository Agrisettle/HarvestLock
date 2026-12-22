-- Issue #507: phone + OTP login for cooperative members, with SIM-swap
-- safeguards. Issue #508: challenge -> access/refresh session tokens for
-- the three wallet-connected frontends.
--
-- No table here stores a raw phone number or a raw OTP/session token.
-- Phones are keyed by a server-peppered HMAC so a database-only leak cannot
-- be brute-forced against the small Nigerian phone-number keyspace, and
-- OTP codes/tokens are stored only as salted/hashed values. This matches
-- the identity-session-model.md NDPA rule that OTP logs and challenge rows
-- must not become a second copy of the identity map.

CREATE TABLE member_otp_challenges (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- HMAC-SHA256(server pepper, normalized E.164 digits). Never the phone.
  phone_hash            TEXT NOT NULL,
  -- HMAC-SHA256(fresh random salt, 6-digit code). The code itself exists
  -- only in the one outgoing SMS, never at rest.
  code_hash             TEXT NOT NULL,
  code_salt             TEXT NOT NULL,
  -- Allocation rows matched to this phone at request time, so verify
  -- never needs the phone number again.
  member_ids            UUID[] NOT NULL DEFAULT '{}',
  -- Provider SIM-swap signal captured at request time. Null/false means
  -- the provider exposed no recent-swap signal (Termii's public API does
  -- not today; docs/identity-session-model.md records this gap).
  sim_swap_flag         BOOLEAN NOT NULL DEFAULT false,
  sim_swap_changed_at   TIMESTAMPTZ,
  attempts              INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts          INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  expires_at            TIMESTAMPTZ NOT NULL,
  consumed_at           TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX member_otp_challenges_phone_idx
  ON member_otp_challenges (phone_hash, created_at DESC);
CREATE INDEX member_otp_challenges_expiry_idx
  ON member_otp_challenges (expires_at);

-- One row per phone-number change or provider-reported SIM swap. A recent
-- row blocks payout-affecting actions for MEMBER_SIM_SWAP_COOLDOWN_DAYS
-- (default 7) even after a successful OTP login.
CREATE TABLE member_phone_changes (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_hash    TEXT NOT NULL,
  changed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  recent_swap   BOOLEAN NOT NULL DEFAULT false,
  source        TEXT NOT NULL DEFAULT 'user'
                  CHECK (source IN ('user', 'provider', 'ussd')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX member_phone_changes_phone_idx
  ON member_phone_changes (phone_hash, changed_at DESC);

-- A verified member session. Scope is deliberately fixed to read-only:
-- member sessions can view their own allocations/statements and perform
-- low-risk actions, and never authorise money movement directly.
CREATE TABLE member_auth_sessions (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash    TEXT NOT NULL UNIQUE,
  phone_hash    TEXT NOT NULL,
  member_ids    UUID[] NOT NULL DEFAULT '{}',
  scope         TEXT NOT NULL DEFAULT 'member_read'
                  CHECK (scope IN ('member_read')),
  sim_swap_flag BOOLEAN NOT NULL DEFAULT false,
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX member_auth_sessions_phone_idx
  ON member_auth_sessions (phone_hash);
CREATE INDEX member_auth_sessions_expiry_idx
  ON member_auth_sessions (expires_at);

-- Wallet challenge nonces for #508. Consumed once, short-lived.
CREATE TABLE auth_challenges (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_key    TEXT NOT NULL,
  nonce         TEXT NOT NULL UNIQUE,
  challenge     TEXT NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  consumed_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX auth_challenges_public_key_idx
  ON auth_challenges (public_key, expires_at DESC);

-- Access/refresh token pairs are stored as SHA-256 hashes only. Refreshing
-- rotates the pair and revokes the old row, so a captured refresh token is
-- single-use (replay-testable).
CREATE TABLE auth_sessions (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  public_key            TEXT NOT NULL,
  access_token_hash     TEXT NOT NULL UNIQUE,
  refresh_token_hash    TEXT NOT NULL UNIQUE,
  access_expires_at     TIMESTAMPTZ NOT NULL,
  refresh_expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at            TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX auth_sessions_public_key_idx ON auth_sessions (public_key);
CREATE INDEX auth_sessions_refresh_idx ON auth_sessions (refresh_expires_at);
