-- Notifications for buyers when their KYB verification lapses or changes status (#617).
CREATE TABLE IF NOT EXISTS kyb_notifications (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account        TEXT NOT NULL,
  anchor_domain  TEXT NOT NULL,
  previous_status TEXT NOT NULL,
  new_status     TEXT NOT NULL,
  reason         TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  read_at        TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS kyb_notifications_account_idx ON kyb_notifications (account, created_at DESC);
