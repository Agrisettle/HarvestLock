import { useCallback, useEffect, useState } from "react";
import type { MultisigProposal, CommitmentDetail as CommitmentDetailType } from "../api";
import {
  buildFlagDisputeTx,
  getResolveDisputeProposal,
  proposeResolveDispute,
  refreshReadyProposalXdr,
  signMultisigProposal,
  submitTx,
} from "../api";
import { signAuthEntry, signTransactionXdr } from "../wallet";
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
 *   same shape as this app's existing `mark_checkpoint`/`confirm_delivery`
 *   actions in `CommitmentDetail.tsx` (there's nothing to stage — one
 *   signature is the whole transaction).
 * - **Resolving** (`Status === "Disputed"`) needs all *three* parties'
 *   auth, so it reuses buyer-app/coop-pwa's proven staged propose/sign/
 *   finalize mechanism (`ReassignBuyerSection.tsx` there, for two pending
 *   signers) — genuinely new machinery for *this* app, though, since its
 *   original two actions are both single-signer and it never had a
 *   Cancel/ReassignBuyer-equivalent component to generalize from before
 *   now. `wallet.ts` gained `signAuthEntry` for exactly this. Same
 *   `justApproved` local-state gap as the other two apps' copies: once a
 *   signer's entry is recorded, the API's `pending_entries` stops naming
 *   them, so this component can't tell purely from a page reload that
 *   "you already signed."
 *
 * Checks all *three* named parties (buyer, cooperative, warehouse
 * operator), not just the warehouse operator this app is nominally
 * built for — nothing stops the buyer's or cooperative's wallet from
 * connecting here if they have the link, and they should be able to act
 * exactly as the contract's own auth model allows.
 *
 * Identical to buyer-app/coop-pwa's copy of this file — same
 * small-duplication call as `wallet.ts`/`api.ts` across the three apps,
 * not a shared package.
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

  const disputed = commitment.status === "Disputed";
  const disputable = DISPUTABLE_STATUSES.has(commitment.status);

  const refresh = useCallback(() => {
    if (!disputed) {
      setProposal(null);
      return;
    }
    getResolveDisputeProposal(contractId)
      .then((res) => setProposal(res.proposal))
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

  if (!walletAddress || !isParty(commitment, walletAddress)) return null;
  if (!disputed && !disputable) return null;

  function handleFlag() {
    setBusy(true);
    setError(null);
    buildFlagDisputeTx(contractId, walletAddress!, walletAddress!)
      .then(({ xdr }) => signTransactionXdr(xdr, walletAddress!))
      .then((signedXdr) => submitTx(signedXdr, contractId))
      .then(() => onDisputeChanged())
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  function handlePropose() {
    setBusy(true);
    setError(null);
    proposeResolveDispute(contractId, walletAddress!)
      .then(setProposal)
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
        setProposal(updated);
        setJustApproved(true);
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
      .then(() => {
        setProposal(null);
        onDisputeChanged();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  const isPendingSigner = proposal?.pending_entries.some((e) => e.address === walletAddress) ?? false;
  const iAmProposer = proposal?.proposer_address === walletAddress;

  return (
    <div className="dispute-section">
      {/* `role="alert"` so the rejection message is announced rather than
          silently painted above the button the user just activated. */}
      {error && <div className="error-banner" role="alert">{error}</div>}

      {!disputed && (
        <button
          className="action-button secondary"
          onClick={handleFlag}
          disabled={busy}
          aria-busy={busy}
        >
          {busy ? "Flagging…" : "Flag a dispute"}
        </button>
      )}

      {disputed && !proposal && (
        <>
          <p className="cancel-status">
            This commitment is disputed — every other action is frozen until it's resolved.
          </p>
          <button
            className="action-button secondary"
            onClick={handlePropose}
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? "Proposing…" : "Propose resolving this dispute"}
          </button>
        </>
      )}

      {proposal?.status === "pending" && iAmProposer && (
        <p className="cancel-status" role="status">Resolution proposed — waiting for the other two parties to approve.</p>
      )}

      {proposal?.status === "pending" && isPendingSigner && (
        <>
          <p className="cancel-status" role="status">A party wants to resolve this dispute and resume normal processing.</p>
          <button
            className="action-button secondary"
            onClick={handleApprove}
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? "Approving…" : "Approve resolution"}
          </button>
        </>
      )}

      {proposal?.status === "pending" && justApproved && !isPendingSigner && !iAmProposer && (
        <p className="cancel-status" role="status">Approved — waiting for the remaining party to approve too.</p>
      )}

      {proposal?.status === "ready" && iAmProposer && (
        <button
          className="action-button secondary"
          onClick={handleFinalize}
          disabled={busy}
          aria-busy={busy}
        >
          {busy ? "Finalizing…" : "Finalize resolution"}
        </button>
      )}

      {proposal?.status === "ready" && !iAmProposer && (
        <p className="cancel-status" role="status">Approved — waiting for the proposer to finalize.</p>
      )}

      {disputed && <EvidenceTimeline commitment={commitment} contractId={contractId} walletAddress={walletAddress} />}
    </div>
  );
}
