CREATE TABLE coop_challenges (
  id text PRIMARY KEY, challenge text NOT NULL,
  expires timestamptz NOT NULL DEFAULT now() + interval '2 minutes'
);
CREATE INDEX coop_challenge_expiry ON coop_challenges(expires);
CREATE TABLE coop_sponsorship (day date PRIMARY KEY, attempts integer NOT NULL);
