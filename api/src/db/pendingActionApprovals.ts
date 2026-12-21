import { pool } from "./pool.js";

/**
 * Two-person approval before a buyer locks funds (#559) -- see
 * migrations/026_two_person_approval.sql for the schema and why this sits
 * one step before db/pendingMultisigProposals.ts: that module coordinates
 * collecting on-chain signatures for a transaction that has already been
 * approved to proceed; this module coordinates the business-process
 * approval itself. A drafter prepares `terms`, submits for approval, and a
 * *different* identity must approve before the drafter is allowed to move
 * on to building/signing the actual transaction. Works the same way
 * whichever identity is behind `draftedBy`/`approvedBy` -- an organisation
 * using a multisig buyer account passes one of its signers' addresses for
 * each, and self-approval is still address-level: two different signers of
 * the same multisig account satisfy it, one signer approving their own
 * draft does not.
 */

export type ApprovalAction = "lock" | "settle" | "cancel" | "reassign_buyer" | "set_allocation";
export type ApprovalStatus = "draft" | "pending_approval" | "approved" | "rejected" | "expired";

export interface PendingActionApproval {
  id: string;
  contract_id: string;
  action: ApprovalAction;
  terms: Record<string, unknown>;
  drafted_by: string;
  status: ApprovalStatus;
  approved_by: string | null;
  approved_at: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
}

export class SelfApprovalError extends Error {
  constructor() {
    super("The drafter of an action cannot also approve it.");
    this.name = "SelfApprovalError";
  }
}

export class ApprovalExpiredError extends Error {
  constructor() {
    super("This approval request has expired.");
    this.name = "ApprovalExpiredError";
  }
}

export class ApprovalNotPendingError extends Error {
  constructor(status: ApprovalStatus) {
    super(`Expected a pending_approval request, found status "${status}".`);
    this.name = "ApprovalNotPendingError";
  }
}

/** Creates a draft in `draft` status. Call {@link submitForApproval} to move it to `pending_approval`. */
export async function createDraft(opts: {
  contractId: string;
  action: ApprovalAction;
  terms: Record<string, unknown>;
  draftedBy: string;
  expiresInHours?: number;
}): Promise<PendingActionApproval> {
  const expiresInHours = opts.expiresInHours ?? 24;
  const { rows } = await pool.query<PendingActionApproval>(
    `INSERT INTO pending_action_approvals (contract_id, action, terms, drafted_by, status, expires_at)
     VALUES ($1, $2, $3, $4, 'draft', now() + ($5 || ' hours')::interval)
     RETURNING *`,
    [opts.contractId, opts.action, JSON.stringify(opts.terms), opts.draftedBy, expiresInHours],
  );
  const row = rows[0];
  if (!row) throw new Error("insert of pending action approval returned no row");
  return row;
}

export async function getApprovalById(id: string): Promise<PendingActionApproval | null> {
  const { rows } = await pool.query<PendingActionApproval>("SELECT * FROM pending_action_approvals WHERE id = $1", [id]);
  return rows[0] ?? null;
}

/**
 * Moves a draft into `pending_approval`. Resets `expires_at` from now, so
 * the expiry window covers the time an approver actually has to act, not
 * however long the draft sat unsubmitted.
 */
export async function submitForApproval(id: string, expiresInHours = 24): Promise<PendingActionApproval> {
  const { rows } = await pool.query<PendingActionApproval>(
    `UPDATE pending_action_approvals
     SET status = 'pending_approval', expires_at = now() + ($2 || ' hours')::interval
     WHERE id = $1 AND status = 'draft'
     RETURNING *`,
    [id, expiresInHours],
  );
  const row = rows[0];
  if (!row) throw new Error(`no draft-status pending_action_approvals row with id ${id}`);
  return row;
}

export type ApproveResult =
  | { outcome: "approved"; row: PendingActionApproval }
  | { outcome: "self_approval_rejected" }
  | { outcome: "expired" }
  | { outcome: "not_pending"; status: ApprovalStatus }
  | { outcome: "not_found" };

/**
 * The approval gate. Self-approval is rejected before the expiry check (an
 * expired self-approval attempt should still read as "you can't approve
 * your own draft", not "it expired" -- the two are independent failures
 * and a caller showing one error at a time should see the more
 * fundamental one). Expiry is checked in application code rather than left
 * to a sweep job so a request stays authoritative to the millisecond
 * `expires_at` records, and so a row that nobody ever revisits can still be
 * told apart from one someone just tried to act on.
 */
export async function approve(id: string, approverAddress: string): Promise<ApproveResult> {
  const existing = await getApprovalById(id);
  if (!existing) return { outcome: "not_found" };
  if (existing.drafted_by === approverAddress) return { outcome: "self_approval_rejected" };
  if (existing.status !== "pending_approval") return { outcome: "not_pending", status: existing.status };
  if (new Date(existing.expires_at).getTime() <= Date.now()) {
    await pool.query("UPDATE pending_action_approvals SET status = 'expired' WHERE id = $1 AND status = 'pending_approval'", [id]);
    return { outcome: "expired" };
  }

  const { rows } = await pool.query<PendingActionApproval>(
    `UPDATE pending_action_approvals
     SET status = 'approved', approved_by = $2, approved_at = now()
     WHERE id = $1 AND status = 'pending_approval'
     RETURNING *`,
    [id, approverAddress],
  );
  const row = rows[0];
  if (!row) return { outcome: "not_pending", status: existing.status };
  return { outcome: "approved", row };
}

export async function reject(id: string, approverAddress: string): Promise<ApproveResult> {
  const existing = await getApprovalById(id);
  if (!existing) return { outcome: "not_found" };
  if (existing.drafted_by === approverAddress) return { outcome: "self_approval_rejected" };
  if (existing.status !== "pending_approval") return { outcome: "not_pending", status: existing.status };

  const { rows } = await pool.query<PendingActionApproval>(
    `UPDATE pending_action_approvals SET status = 'rejected' WHERE id = $1 AND status = 'pending_approval' RETURNING *`,
    [id],
  );
  const row = rows[0];
  if (!row) return { outcome: "not_pending", status: existing.status };
  return { outcome: "approved", row };
}

/** Finds the one active (draft or pending_approval, unexpired) request for a contract+action, if any. */
export async function findActiveApproval(contractId: string, action: ApprovalAction): Promise<PendingActionApproval | null> {
  const { rows } = await pool.query<PendingActionApproval>(
    `SELECT * FROM pending_action_approvals
     WHERE contract_id = $1 AND action = $2
       AND status IN ('draft', 'pending_approval') AND expires_at > now()
     ORDER BY created_at DESC
     LIMIT 1`,
    [contractId, action],
  );
  return rows[0] ?? null;
}

export type TermsDiff = Record<string, { before: unknown; after: unknown }>;

/**
 * The diff an approver sees: every key present in either side whose value
 * differs, read-only and independent of storage -- `before` is supplied by
 * the caller (the action's current on-chain/DB state at review time, which
 * this module has no way to fetch itself since it's action-specific), not
 * frozen into the draft row, so the approver always compares against the
 * live state rather than a snapshot that could go stale while the request
 * sits pending.
 */
export function diffTerms(before: Record<string, unknown>, after: Record<string, unknown>): TermsDiff {
  const diff: TermsDiff = {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    const b = before[key];
    const a = after[key];
    if (JSON.stringify(b) !== JSON.stringify(a)) {
      diff[key] = { before: b ?? null, after: a ?? null };
    }
  }
  return diff;
}

/** Sweeps pending_approval/draft rows whose expiry has passed into `expired`. Safe to call repeatedly (e.g. from the nightly job). */
export async function expireOverdueApprovals(): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE pending_action_approvals SET status = 'expired'
     WHERE status IN ('draft', 'pending_approval') AND expires_at <= now()`,
  );
  return rowCount ?? 0;
}
