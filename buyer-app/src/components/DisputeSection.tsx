import { useCallback, useEffect, useRef, useState } from "react";
import type { MultisigProposal, CommitmentDetail as CommitmentDetailType } from "../api";
import {
  assertSubmitted,
  buildFlagDisputeTx,
  getResolveDisputeProposal,
  proposeResolveDispute,
  refreshReadyProposalXdr,
  signMultisigProposal,
  submitTx,
  waitForTransaction,
} from "../api";
import { signAuthEntry, signTransactionXdr } from "../wallet";
import { MediationThread } from "./MediationThread";
import { EvidenceTimeline } from "./EvidenceTimeline";

/** Mirrors lib.rs's flag_dispute() reachable-state range — Locked through Delivered, never Draft (nothing escrowed yet to freeze) and never a terminal status. */
const DISPUTABLE_STATUSES = new Set([
  "Locked",
  "Advance1Released",
  "CheckpointPassed",
  "Advance2Released",
  "ReadyForDelivery",
  "Delivered",
]);

function isParty(commitment: CommitmentDetailType, address: string): boolean {
  return address === commitment.buyer || address === commitment.cooperative || address === commitment.warehouse_operator;
}

/**
 * PRD's must-have "dispute flagging with defined escalation"
 * (api/HANDOFF.md, HarvestLock-Contracts' Deployment 10). Two distinct
 * shapes, not one, since flagging and resolving are genuinely different
 * mechanisms:
 *
 * - **Flagging** (`Status` not yet `Disputed`) is single-signer — any one
 *   of buyer/cooperative/warehouse operator, own build → sign → submit,
 *   same shape as the `lock`/`settle` actions in `CommitmentDetail.tsx`
 *   rather than `CancelSection`'s propose/approve/finalize (there's
 *   nothing to stage — one signature is the whole transaction).
 * - **Resolving** (`Status === "Disputed"`) needs all *three* parties'
 *   auth, so it reuses the exact staged propose/sign/finalize mechanism
 *   `ReassignBuyerSection` already proved for two pending signers,
 *   generalized to two pending signers here too (whichever two of the
 *   three didn't propose) — including its `justApproved` local-state
 *   gap: once a signer's entry is recorded, the API's `pending_entries`
 *   stops naming them, so this component can't tell purely from a page
 *   reload that "you already signed" — same documented, deliberate
 *   limitation as `ReassignBuyerSection`'s.
 *
 * Unlike `CancelSection` (buyer/cooperative only) this checks all
 * *three* named parties, since flag_dispute/resolve_dispute genuinely
 * involve the warehouse operator too — nothing stops that party's
 * wallet from connecting to this app if they have the link, and they
 * should be able to act here exactly as the contract's own auth model
 * allows, not a subset of it.
 */
export function DisputeSection({
  commitment,
  contractId,
  walletAddress,
  onDisputeChanged,
}: {
  commitment: CommitmentDetailType;
  contractId: string;
  walletAddress: string | null;
  onDisputeChanged: () => void;
}) {
  const [proposal, setProposal] = useState<MultisigProposal | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [justApproved, setJustApproved] = useState(false);
  const sectionRef = useRef<HTMLDivElement>(null);
  // The 10 s poll and a signature POST can be in flight at the same time
  // (Freighter's popup alone can stay open for 60 s). Sequence the reads so a
  // GET that started before a local mutation can't re-offer an already-signed
  // auth entry, which would just produce a confusing duplicate-signature 400.
  const refreshSeq = useRef(0);

  const disputed = commitment.status === "Disputed";
  const disputable = DISPUTABLE_STATUSES.has(commitment.status);

  const invalidatePendingRefresh = () => {
    refreshSeq.current += 1;
  };

  const refresh = useCallback(() => {
    if (!disputed) {
      invalidatePendingRefresh();
      setProposal(null);
      setJustApproved(false);
      return;
    }
    const seq = ++refreshSeq.current;
    getResolveDisputeProposal(contractId)
      .then((res) => {
        if (seq === refreshSeq.current) setProposal(res.proposal);
      })
      .catch(() => {
        // Best-effort — a failed poll shouldn't break the rest of the page.
      });
  }, [contractId, disputed]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    if (proposal?.status !== "pending") return;
    const id = setInterval(refresh, 10_000);
    return () => clearInterval(id);
  }, [proposal?.status, refresh]);

  // The activated control is replaced by the next step's UI (or unmounted),
  // which would drop keyboard focus to <body>; park it on the section.
  const keepFocus = () => sectionRef.current?.focus();

  if (!walletAddress || !isParty(commitment, walletAddress)) return null;
  if (!disputed && !disputable) return null;

  function handleFlag() {
    setBusy(true);
    setError(null);
    buildFlagDisputeTx(contractId, walletAddress!, walletAddress!)
      .then(({ xdr }) => signTransactionXdr(xdr, walletAddress!))
      .then((signedXdr) => submitTx(signedXdr, contractId))
      .then((answer) => (answer.status === "PENDING" ? waitForTransaction(answer.hash) : answer))
      .then((result) => {
        assertSubmitted(result);
        keepFocus();
        onDisputeChanged();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  function handlePropose() {
    setBusy(true);
    setError(null);
    proposeResolveDispute(contractId, walletAddress!)
      .then((p) => {
        invalidatePendingRefresh();
        setProposal(p);
        keepFocus();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  function handleApprove() {
    const myEntry = proposal?.pending_entries.find((e) => e.address === walletAddress);
    if (!myEntry) return;
    setBusy(true);
    setError(null);
    signAuthEntry(myEntry.entry_xdr, walletAddress!)
      .then((signedEntryXdr) => signMultisigProposal(contractId, proposal!.id, walletAddress!, signedEntryXdr))
      .then((updated) => {
        invalidatePendingRefresh();
        setProposal(updated);
        setJustApproved(true);
        keepFocus();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  function handleFinalize() {
    if (!proposal?.ready_xdr) return;
    setBusy(true);
    setError(null);
    refreshReadyProposalXdr(contractId, proposal.id)
      .then(({ xdr }) => signTransactionXdr(xdr, walletAddress!))
      .then((signedXdr) => submitTx(signedXdr, contractId, proposal.id))
      .then((answer) => (answer.status === "PENDING" ? waitForTransaction(answer.hash) : answer))
      .then((result) => {
        assertSubmitted(result);
        invalidatePendingRefresh();
        // Keep the ready proposal on screen until the parent's chain read
        // replaces the disputed commitment. Clearing it first flashes
        // "Propose resolving this dispute" for a dispute that just landed.
        keepFocus();
        onDisputeChanged();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  const isPendingSigner = proposal?.pending_entries.some((e) => e.address === walletAddress) ?? false;
  // A split comes from an offer accepted in mediation (#582) and needs only
  // the buyer and the cooperative; a plain resolution needs all three.
  const isSplit = proposal?.method === "resolve_dispute_split";
  const iAmProposer = proposal?.proposer_address === walletAddress;

  return (
    <div className="dispute-section" ref={sectionRef} tabIndex={-1} role="group" aria-label="Dispute">
      {error && <div className="error-banner" role="alert">{error}</div>}

      {!disputed && (
        <button type="button" className="action-button secondary" onClick={handleFlag} disabled={busy} aria-busy={busy}>
          {busy ? "Flagging…" : "Flag a dispute"}
        </button>
      )}

      {disputed && !proposal && (
        <>
          <p className="cancel-status" role="status">
            This commitment is disputed — every other action is frozen until it's resolved.
          </p>
          <button type="button" className="action-button secondary" onClick={handlePropose} disabled={busy} aria-busy={busy}>
            {busy ? "Proposing…" : "Propose resolving this dispute"}
          </button>
        </>
      )}

      {proposal?.status === "pending" && iAmProposer && (
        <p className="cancel-status" role="status">
          {isSplit
            ? "Settlement split proposed — waiting for the other party to approve."
            : "Resolution proposed — waiting for the other two parties to approve."}
        </p>
      )}

      {proposal?.status === "pending" && isPendingSigner && (
        <>
          <p className="cancel-status" role="status">
            {isSplit
              ? "A settlement offer was accepted in mediation: approve to split the remaining escrow as offered."
              : "A party wants to resolve this dispute and resume normal processing."}
          </p>
          <button type="button" className="action-button secondary" onClick={handleApprove} disabled={busy} aria-busy={busy}>
            {busy ? "Approving…" : "Approve resolution"}
          </button>
        </>
      )}

      {proposal?.status === "pending" && justApproved && !isPendingSigner && !iAmProposer && (
        <p className="cancel-status" role="status">Approved — waiting for the remaining party to approve too.</p>
      )}

      {proposal?.status === "ready" && iAmProposer && (
        <button type="button" className="action-button secondary" onClick={handleFinalize} disabled={busy} aria-busy={busy}>
          {busy ? "Finalizing…" : "Finalize resolution"}
        </button>
      )}

      {proposal?.status === "ready" && !iAmProposer && (
        <p className="cancel-status" role="status">Approved — waiting for the proposer to finalize.</p>
      )}

      {disputed && (
        <MediationThread
          commitment={commitment}
          contractId={contractId}
          walletAddress={walletAddress}
          onProposalStaged={refresh}
        />
      )}

      {disputed && <EvidenceTimeline commitment={commitment} contractId={contractId} walletAddress={walletAddress} />}
    </div>
  );
}
