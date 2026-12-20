import { useCallback, useEffect, useState } from "react";
import type { MultisigProposal, CommitmentDetail as CommitmentDetailType } from "../api";
import { getReassignBuyerProposal, proposeReassignBuyer, refreshReadyProposalXdr, signMultisigProposal, submitTx } from "../api";
import { useI18n } from "../i18n";
import type { AvailableActions } from "../availableActions";
import { signAuthEntry, signTransactionXdr } from "../wallet";
import { StandingBadge } from "./StandingBadge";

// A Stellar G... public key is exactly 56 base32 characters -- cheap
// enough to check client-side before firing off a standing lookup on
// every keystroke of a still-incomplete address (issue #572).
function looksLikeStellarAddress(value: string): boolean {
  return /^G[A-Z2-7]{55}$/.test(value.trim());
}

/**
 * The staged multi-party `reassign_buyer` UX (api/HANDOFF.md) — same
 * propose/sign/finalize mechanism as `CancelSection.tsx`'s, generalized
 * to three parties instead of two. Two real differences from cancel:
 *
 * 1. Only the commitment's *current* buyer may propose (the API rejects
 *    anyone else with 403) — reassignment is the outgoing buyer's own
 *    decision to initiate (PRD §4.8), not something the cooperative or
 *    the incoming buyer can kick off. So the propose step here is a form
 *    (collect the new buyer's address), not a bare button.
 * 2. There are *two* pending signers, not one (cooperative and the
 *    incoming buyer), and the incoming buyer isn't yet a party to the
 *    commitment at all when they view it — they're identified purely by
 *    appearing in the fetched proposal's `pending_entries`, not by any
 *    field on `commitment` itself. Once they've signed, the API's
 *    proposal response no longer names them (`pending_entries` only
 *    lists still-unsigned entries) — `justApproved` is local, per-session
 *    state that keeps showing them the "waiting" state after they act,
 *    without needing the server to remember who they were. A page reload
 *    after that point genuinely can't recover "you were involved" from
 *    the API alone; this component doesn't try to.
 */
export function ReassignBuyerSection({
  commitment,
  actions,
  contractId,
  walletAddress,
  onReassigned,
}: {
  commitment: CommitmentDetailType;
  actions: AvailableActions | null;
  contractId: string;
  walletAddress: string | null;
  onReassigned: () => void;
}) {
  const { t } = useI18n();
  const [proposal, setProposal] = useState<MultisigProposal | null>(null);
  const [newBuyerInput, setNewBuyerInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [justApproved, setJustApproved] = useState(false);

  const reassignable = actions?.reassign_buyer.allowed ?? false;

  const refresh = useCallback(() => {
    if (!reassignable) {
      setProposal(null);
      return;
    }
    getReassignBuyerProposal(contractId)
      .then((res) => setProposal(res.proposal))
      .catch(() => {
        // Best-effort — a failed poll shouldn't break the rest of the page.
      });
  }, [contractId, reassignable]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    if (proposal?.status !== "pending") return;
    const id = setInterval(refresh, 10_000);
    return () => clearInterval(id);
  }, [proposal?.status, refresh]);

  if (!walletAddress || !reassignable) return null;

  const isCurrentBuyer = walletAddress === commitment.buyer;
  const isPendingSigner = proposal?.pending_entries.some((e) => e.address === walletAddress) ?? false;
  const isKnownParty = isCurrentBuyer || isPendingSigner || justApproved;
  if (!isKnownParty) return null;

  function handlePropose(e: React.FormEvent) {
    e.preventDefault();
    if (!newBuyerInput.trim()) return;
    setBusy(true);
    setError(null);
    proposeReassignBuyer(contractId, walletAddress!, newBuyerInput.trim())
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
        onReassigned();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  return (
    <div className="reassign-section">
      {error && <div className="error-banner" role="alert">{error}</div>}

      {!proposal && isCurrentBuyer && (
        <form className="reassign-form" onSubmit={handlePropose}>
          <label htmlFor="new-buyer-address">{t("reassign.label")}</label>
          <input
            id="new-buyer-address"
            value={newBuyerInput}
            onChange={(e) => setNewBuyerInput(e.target.value)}
            placeholder={t("reassign.placeholder")}
            spellCheck={false}
          />
          {looksLikeStellarAddress(newBuyerInput) && <StandingBadge address={newBuyerInput.trim()} />}
          <button className="action-button secondary" type="submit" disabled={busy || !newBuyerInput.trim()}>
            {busy ? t("reassign.proposing") : t("reassign.propose")}
          </button>
        </form>
      )}

      {proposal?.status === "pending" && proposal.proposer_address === walletAddress && (
        <p className="cancel-status" role="status">
          {t("reassign.proposed")}
        </p>
      )}

      {proposal?.status === "pending" && isPendingSigner && (
        <>
          <p className="cancel-status" role="status">{t("reassign.otherWants")}</p>
          <button className="action-button secondary" onClick={handleApprove} disabled={busy}>
            {busy ? t("reassign.approving") : t("reassign.approve")}
          </button>
        </>
      )}

      {proposal?.status === "pending" && justApproved && !isPendingSigner && (
        <p className="cancel-status" role="status">{t("reassign.approvedWaitingOther")}</p>
      )}

      {proposal?.status === "ready" && proposal.proposer_address === walletAddress && (
        <button className="action-button secondary" onClick={handleFinalize} disabled={busy}>
          {busy ? t("reassign.finalizing") : t("reassign.finalize")}
        </button>
      )}

      {proposal?.status === "ready" && proposal.proposer_address !== walletAddress && (
        <p className="cancel-status" role="status">{t("reassign.approvedWaitingBuyer")}</p>
      )}
    </div>
  );
}
