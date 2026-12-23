-- #559: two-person approval before a buyer locks funds (or any other
-- money-moving action the API gates this way). This is a step BEFORE
-- pending_multisig_proposals (003/004): that table coordinates collecting
-- on-chain signatures for a transaction that has already been approved to
-- go ahead; this table coordinates the business-process approval itself
-- -- drafter prepares terms, a second person reviews a diff of those
-- terms against the current on-chain state and approves, and only then is
-- the drafter allowed to move on to building/signing the transaction.
--
-- One row per draft action. terms is the drafter's proposed terms as a
-- plain JSON object (shape depends on `action`; e.g. for "lock" it is
-- whatever argument set the lock call takes). drafted_by and
-- approved_by are both Stellar addresses (same shape as every other
-- address column in this schema -- see commitments.buyer_address); the
-- CHECK below is the self-approval guard at the DB layer, a second line
-- of defence behind the application-level check in
-- db/pendingActionApprovals.ts (belt-and-braces: a direct psql UPDATE
-- bypassing the application can't create a self-approved row either).
CREATE TABLE pending_action_approvals (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_id   TEXT NOT NULL,
  action        TEXT NOT NULL,
  terms         JSONB NOT NULL,
  drafted_by    TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'expired')),
  approved_by   TEXT,
  approved_at   TIMESTAMPTZ,
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pending_action_approvals_no_self_approval CHECK (approved_by IS NULL OR approved_by != drafted_by)
);

-- Mirrors pending_multisig_proposals' indexing reasoning: "at most one
-- active draft/pending approval per (contract, action)" is an
-- application-level rule (expiry makes it time-dependent, so a plain
-- unique index can't express it), but the common lookup -- "is there an
-- open one of these right now" -- is by (contract_id, action), so that's
-- what's indexed.
CREATE INDEX pending_action_approvals_contract_action_idx ON pending_action_approvals (contract_id, action);

CREATE TRIGGER pending_action_approvals_updated_at
  BEFORE UPDATE ON pending_action_approvals
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
