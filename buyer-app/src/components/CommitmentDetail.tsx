import type { AvailableActions } from "../availableActions";
import { actionsOf, useAvailableActions } from "../availableActions";
import { ActionReasons } from "./ActionReasons";
import type { CommitmentDetail as CommitmentDetailType } from "../api";
import { StatusBadge } from "./StatusBadge";
import { CancelSection } from "./CancelSection";
import { BreakClauseSection } from "./BreakClauseSection";
import { ReassignBuyerSection } from "./ReassignBuyerSection";
import { DisputeSection } from "./DisputeSection";
import { PublicRulings } from "./PublicRulings";
import { FxEstimateSection } from "./FxEstimateSection";
import { Rung2ConsentSection } from "./Rung2ConsentSection";
import { SettlementExplainer } from "./SettlementExplainer";
import { OverDeliveryOfferSection } from "./OverDeliveryOfferSection";
import { AddressChip } from "./AddressChip";
import { formatDuration, formatTokenAmount } from "../amount";

const deadlineFormatter = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

function formatDeadline(unixSecs: string): string {
  const n = Number(unixSecs);
  // The contract stores 0 as "unset" — release_advance_N hasn't run yet,
  // so no claim window exists to show. Not an error, not epoch-1970.
  if (n === 0) return "not yet opened";
  return `${deadlineFormatter.format(new Date(n * 1000))} UTC`;
}

function formatBps(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

function claimState(claimed: boolean, expired: boolean): string {
  if (claimed) return "released";
  if (expired) return "window expired, reclaimable";
  return "pending";
}

/** Buyer-facing framing: what's still outstanding, in plain language. */
function pendingSummary(c: CommitmentDetailType): string {
  if (c.status === "Settled") return "Settled — the full remaining balance has been paid to the cooperative.";
  if (c.status === "Cancelled") return "Cancelled — this commitment was unwound.";
  if (c.status === "Defaulted" || c.status === "Disputed") return `${c.status} — needs attention.`;

  const outstanding: string[] = [];
  if (!c.advance1_claimed && !c.advance1_expired) outstanding.push("advance 1 not yet released or claimed");
  if (!c.advance2_claimed && !c.advance2_expired) outstanding.push("advance 2 not yet released or claimed");
  if (outstanding.length === 0) {
    return "Both advances are resolved — this commitment is ready to settle.";
  }
  return `Pending: ${outstanding.join("; ")}.`;
}

export type PrimaryAction = "lock" | "settle" | null;

/**
 * Which top-level button to offer, taken from the API's answer (issue #607)
 * instead of re-deriving it from status and wallet here. With no answer
 * (no wallet connected, still loading, or the check failed) nothing shows.
 */
export function primaryAction(actions: AvailableActions | null): PrimaryAction {
  if (actions?.lock.allowed) return "lock";
  if (actions?.settle.allowed) return "settle";
  return null;
}

export function CommitmentDetail({
  commitment,
  contractId,
  walletAddress,
  onAction,
  actionInFlight,
  actionError,
  onCancelled,
  onReassigned,
  onDisputeChanged,
  onOverDeliveryUpdated,
}: {
  commitment: CommitmentDetailType;
  contractId: string;
  walletAddress: string | null;
  onAction: (action: "lock" | "settle") => void;
  actionInFlight: boolean;
  actionError: string | null;
  onCancelled: () => void;
  onReassigned: () => void;
  onDisputeChanged: () => void;
  onOverDeliveryUpdated?: () => void;
}) {
  const actionsState = useAvailableActions(contractId, walletAddress, commitment);
  const actions = actionsOf(actionsState);
  const action = primaryAction(actions);

  return (
    <div className="card">
      <div className="detail-header">
        <StatusBadge status={commitment.status} />
        <AddressChip address={contractId} className="contract-id" />
      </div>

      <p className="pending-summary" role="status" aria-live="polite">{pendingSummary(commitment)}</p>

      {actionError && <div className="error-banner" role="alert">{actionError}</div>}
      <ActionReasons state={actionsState} names={["lock", "settle", "cancel", "reassign_buyer", "flag_dispute"]} />

      {action && (
        <button
          type="button"
          className="action-button"
          onClick={() => onAction(action)}
          disabled={actionInFlight}
          aria-busy={actionInFlight}
        >
          {actionInFlight
            ? action === "lock"
              ? "Locking…"
              : "Settling…"
            : action === "lock"
              ? "Lock deposit"
              : "Settle"}
        </button>
      )}

      <CancelSection commitment={commitment} contractId={contractId} walletAddress={walletAddress} actions={actions} onCancelled={onCancelled} />
      <BreakClauseSection contractId={contractId} walletAddress={walletAddress} onExited={onCancelled} />
      <ReassignBuyerSection
        commitment={commitment}
        contractId={contractId}
        walletAddress={walletAddress}
        actions={actions}
        onReassigned={onReassigned}
      />
      <DisputeSection
        commitment={commitment}
        contractId={contractId}
        walletAddress={walletAddress}
        actions={actions}
        onDisputeChanged={onDisputeChanged}
      />
      <PublicRulings contractId={contractId} />
      <OverDeliveryOfferSection
        commitment={commitment}
        contractId={contractId}
        walletAddress={walletAddress}
        onUpdated={onOverDeliveryUpdated}
      />
      <Rung2ConsentSection
        commitment={commitment}
        contractId={contractId}
        walletAddress={walletAddress}
      />

      <dl className="party-grid" aria-label="Commitment details">
        <div>
          <dt>Total locked</dt>
          <dd>{formatTokenAmount(commitment.total_amount)}</dd>
        </div>
        <div>
          <dt>Cooperative</dt>
          <dd>
            <AddressChip address={commitment.cooperative} />
          </dd>
        </div>
        <div>
          <dt>Warehouse operator</dt>
          <dd>
            <AddressChip address={commitment.warehouse_operator} />
          </dd>
        </div>
        <div>
          <dt>Token</dt>
          <dd>
            <AddressChip address={commitment.token} />
          </dd>
        </div>
        <div>
          <dt>Buyer (you)</dt>
          <dd>
            <AddressChip address={commitment.buyer} />
          </dd>
        </div>
        <div>
          <dt>Claim window</dt>
          <dd>{formatDuration(commitment.claim_window_secs)}</dd>
        </div>
      </dl>

      <FxEstimateSection commitment={commitment} contractId={contractId} />
      <SettlementExplainer commitment={commitment} contractId={contractId} />

      <div className="tranches-scroll" role="region" aria-label="Tranche schedule" tabIndex={0}>
        <table className="tranches" aria-label="Tranche schedule">
          <thead>
            <tr>
              <th scope="col">Tranche</th>
              <th scope="col">Share</th>
              <th scope="col">Claim deadline</th>
              <th scope="col">State</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Advance 1</th>
              <td>{formatBps(commitment.advance1_bps)}</td>
              <td>{formatDeadline(commitment.advance1_deadline)}</td>
              <td>{claimState(commitment.advance1_claimed, commitment.advance1_expired)}</td>
            </tr>
            <tr>
              <th scope="row">Advance 2</th>
              <td>{formatBps(commitment.advance2_bps)}</td>
              <td>{formatDeadline(commitment.advance2_deadline)}</td>
              <td>{claimState(commitment.advance2_claimed, commitment.advance2_expired)}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
