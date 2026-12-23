import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { pool } from "../src/db/pool.js";
import {
  createDraft,
  submitForApproval,
  approve,
  reject,
  getApprovalById,
  findActiveApproval,
  diffTerms,
  expireOverdueApprovals,
} from "../src/db/pendingActionApprovals.js";

describe("two-person approval before a buyer locks funds (#559)", () => {
  beforeEach(async () => {
    await pool.query("TRUNCATE pending_action_approvals");
  });

  afterAll(async () => {
    await pool.end();
  });

  it("goes draft -> pending_approval -> approved on the happy path", async () => {
    const drafter = Keypair.random().publicKey();
    const approver = Keypair.random().publicKey();
    const contractId = "CDRAFTHAPPY";

    const draft = await createDraft({
      contractId,
      action: "lock",
      terms: { amount: "50000", token: "USDC" },
      draftedBy: drafter,
    });
    expect(draft.status).toBe("draft");
    expect(draft.drafted_by).toBe(drafter);

    const pending = await submitForApproval(draft.id);
    expect(pending.status).toBe("pending_approval");

    const result = await approve(draft.id, approver);
    expect(result.outcome).toBe("approved");
    if (result.outcome !== "approved") throw new Error("unreachable");
    expect(result.row.status).toBe("approved");
    expect(result.row.approved_by).toBe(approver);
    expect(result.row.approved_at).not.toBeNull();

    const reread = await getApprovalById(draft.id);
    expect(reread?.status).toBe("approved");
  });

  it("makes self-approval impossible", async () => {
    const drafter = Keypair.random().publicKey();
    const draft = await createDraft({
      contractId: "CSELFAPPROVE",
      action: "lock",
      terms: { amount: "1000" },
      draftedBy: drafter,
    });
    await submitForApproval(draft.id);

    const result = await approve(draft.id, drafter);
    expect(result.outcome).toBe("self_approval_rejected");

    const reread = await getApprovalById(draft.id);
    expect(reread?.status).toBe("pending_approval");
    expect(reread?.approved_by).toBeNull();
  });

  it("rejects self-approval even for a rejection attempt", async () => {
    const drafter = Keypair.random().publicKey();
    const draft = await createDraft({ contractId: "CSELFREJECT", action: "lock", terms: {}, draftedBy: drafter });
    await submitForApproval(draft.id);

    const result = await reject(draft.id, drafter);
    expect(result.outcome).toBe("self_approval_rejected");
  });

  it("enforces expiry: an approval attempt after expires_at is refused and the row is marked expired", async () => {
    const drafter = Keypair.random().publicKey();
    const approver = Keypair.random().publicKey();
    const draft = await createDraft({
      contractId: "CEXPIRY",
      action: "lock",
      terms: { amount: "1" },
      draftedBy: drafter,
      expiresInHours: 0,
    });
    // expiresInHours: 0 plus a moment of real time puts expires_at in the past.
    await submitForApproval(draft.id, 0);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const result = await approve(draft.id, approver);
    expect(result.outcome).toBe("expired");

    const reread = await getApprovalById(draft.id);
    expect(reread?.status).toBe("expired");
  });

  it("refuses to approve a draft that was never submitted", async () => {
    const drafter = Keypair.random().publicKey();
    const approver = Keypair.random().publicKey();
    const draft = await createDraft({ contractId: "CNOTSUBMITTED", action: "lock", terms: {}, draftedBy: drafter });

    const result = await approve(draft.id, approver);
    expect(result.outcome).toBe("not_pending");
    if (result.outcome !== "not_pending") throw new Error("unreachable");
    expect(result.status).toBe("draft");
  });

  it("returns not_found for an unknown id", async () => {
    const result = await approve("00000000-0000-0000-0000-000000000000", Keypair.random().publicKey());
    expect(result.outcome).toBe("not_found");
  });

  it("finds the active approval for a contract+action and ignores other actions/contracts", async () => {
    const drafter = Keypair.random().publicKey();
    const contractId = "CACTIVE";
    const draft = await createDraft({ contractId, action: "lock", terms: {}, draftedBy: drafter });
    await createDraft({ contractId, action: "settle", terms: {}, draftedBy: drafter });
    await createDraft({ contractId: "COTHER", action: "lock", terms: {}, draftedBy: drafter });

    const active = await findActiveApproval(contractId, "lock");
    expect(active?.id).toBe(draft.id);
  });

  it("an approved request no longer counts as active", async () => {
    const drafter = Keypair.random().publicKey();
    const approver = Keypair.random().publicKey();
    const contractId = "CNOLONGERACTIVE";
    const draft = await createDraft({ contractId, action: "lock", terms: {}, draftedBy: drafter });
    await submitForApproval(draft.id);
    await approve(draft.id, approver);

    const active = await findActiveApproval(contractId, "lock");
    expect(active).toBeNull();
  });

  it("sweeps overdue draft/pending_approval rows to expired", async () => {
    const drafter = Keypair.random().publicKey();
    const draft = await createDraft({
      contractId: "CSWEEP",
      action: "lock",
      terms: {},
      draftedBy: drafter,
      expiresInHours: 0,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const swept = await expireOverdueApprovals();
    expect(swept).toBeGreaterThanOrEqual(1);

    const reread = await getApprovalById(draft.id);
    expect(reread?.status).toBe("expired");
  });

  it("diffTerms reports only the keys that changed, including additions and removals", () => {
    const diff = diffTerms({ amount: "100", token: "USDC" }, { amount: "150", token: "USDC", note: "top-up" });
    expect(diff).toEqual({
      amount: { before: "100", after: "150" },
      note: { before: null, after: "top-up" },
    });
  });

  it("diffTerms reports no diff when terms are identical", () => {
    const diff = diffTerms({ amount: "100" }, { amount: "100" });
    expect(diff).toEqual({});
  });
});
