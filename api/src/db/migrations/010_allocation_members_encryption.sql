-- Field-level envelope encryption + HMAC blind index for allocation_members.
-- Plaintext phone_number is retained only as a nullable legacy column during
-- migration/backfill and is nulled out once encrypted.

ALTER TABLE allocation_members
  ADD COLUMN IF NOT EXISTS phone_encrypted TEXT,
  ADD COLUMN IF NOT EXISTS phone_blind_index TEXT,
  ADD COLUMN IF NOT EXISTS phone_key_id TEXT;

CREATE INDEX IF NOT EXISTS allocation_members_phone_blind_idx
  ON allocation_members (phone_blind_index)
  WHERE phone_blind_index IS NOT NULL;
