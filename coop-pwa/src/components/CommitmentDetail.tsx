import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from "react";
import type { CommitmentDetail as CommitmentDetailType } from "../api";
import { actionsOf, useAvailableActions } from "../availableActions";
import { StatusBadge } from "./StatusBadge";
import { CancelSection } from "./CancelSection";
import { ReassignBuyerSection } from "./ReassignBuyerSection";
import { DisputeSection } from "./DisputeSection";
import { AllocationLedgerSection } from "./AllocationLedgerSection";
import { VoucherElectionSection } from "./VoucherElectionSection";
import { AddressChip } from "./AddressChip";
import { ActionReasons } from "./ActionReasons";
import { formatTokenAmount } from "../amount";
import { useI18n, type Translate, type TranslatePlural } from "../i18n";

// Lazy-loaded: these are supplementary context panels, not needed for the
// primary claim action, and splitting them out of CommitmentDetail's own
// chunk keeps them out of the initial JS budget (#563) even though
// CommitmentDetail itself is statically imported from App.tsx.
const BreakClauseSection = lazy(() =>
  import("./BreakClauseSection").then((m) => ({ default: m.BreakClauseSection })),
);
const FxScenarioSection = lazy(() =>
  import("./FxScenarioSection").then((m) => ({ default: m.FxScenarioSection })),
);
const SeasonContextSection = lazy(() =>
  import("./SeasonContextSection").then((m) => ({ default: m.SeasonContextSection })),
);

function formatDeadline(unixSecs: string, formatter: Intl.DateTimeFormat, t: Translate): string {
  const n = Number(unixSecs);
  // The contract stores 0 as "unset" — release_advance_N hasn't run yet,
  // so no claim window exists to show. Not an error, not epoch-1970.
  if (n === 0) return t("detail.notYetOpened");
  return t("detail.deadlineUtc", { date: formatter.format(new Date(n * 1000)) });
}

function formatBps(bps: number, formatter: Intl.NumberFormat, t: Translate): string {
  return t("common.percent", { value: formatter.format(bps / 100) });
}

function claimState(claimed: boolean, expired: boolean, t: Translate): string {
  if (claimed) return t("detail.claimed");
  if (expired) return t("detail.expired");
  return t("detail.pending");
}

/** Seconds → localized "7 days" / "36 hours" / raw seconds when not a whole unit. */
function formatDuration(secs: string, t: Translate, tPlural: TranslatePlural): string {
  let n: bigint;
  try {
    n = BigInt(secs);
  } catch {
    return t("duration.raw", { seconds: secs });
  }
  if (n > 0n && n % 86_400n === 0n) return tPlural("duration.days", Number(n / 86_400n));
  if (n > 0n && n % 3_600n === 0n) return tPlural("duration.hours", Number(n / 3_600n));
  return t("duration.raw", { seconds: secs });
}

export function CommitmentDetail({
  commitment,
  contractId,
  walletAddress,
  onClaim,
  claimingTranche,
  claimError,
  onCancelled,
  onReassigned,
  onDisputeChanged,
}: {
  commitment: CommitmentDetailType;
  contractId: string;
  walletAddress: string | null;
  onClaim: (tranche: 1 | 2) => void;
  claimingTranche: 1 | 2 | null;
  claimError: string | null;
  onCancelled: () => void;
  onReassigned: () => void;
  onDisputeChanged: () => void;
}) {
  const { t, tPlural, intlLocale } = useI18n();
  const actionsState = useAvailableActions(contractId, walletAddress, commitment);
  const actions = actionsOf(actionsState);
  const [showVoucherElections, setShowVoucherElections] = useState(false);
  const deadlineFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(intlLocale, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "UTC",
      }),
    [intlLocale],
  );
  const percentFormatter = useMemo(
    () =>
      new Intl.NumberFormat(intlLocale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
    [intlLocale],
  );

  // claim_advance_* is cooperative-auth-gated (lib.rs) — offering the
  // button to a connected wallet that isn't the cooperative would just
  // produce an on-chain auth rejection, so it's hidden instead.
  const isCooperative = walletAddress !== null && walletAddress === commitment.cooperative;

  // A claim disables its button and then removes it, which would drop
  // keyboard focus to <body>. Park focus on the tranche table instead, so Tab
  // carries on from the row that changed -- unless the user has already moved
  // on to something else while the claim was running.
  const tranchesRef = useRef<HTMLDivElement>(null);
  const wasClaiming = useRef(false);
  useEffect(() => {
    if (claimingTranche !== null) {
      wasClaiming.current = true;
      return;
    }
    if (!wasClaiming.current) return;
    wasClaiming.current = false;
    if (document.activeElement === document.body) tranchesRef.current?.focus();
  }, [claimingTranche]);

  // Both advances can be open at once, and two buttons that only say "Claim"
  // can't be told apart out of the table. Each is described by its row's first
  // cell, so a screen reader announces "Claim, Advance 1".
  const id = useId();

  return (
    <div className="card">
      <div className="detail-header">
        <StatusBadge status={commitment.status} />
        <AddressChip address={contractId} className="contract-id" />
      </div>

      <CancelSection commitment={commitment} contractId={contractId} walletAddress={walletAddress} actions={actions} onCancelled={onCancelled} />
      <Suspense fallback={null}>
        <BreakClauseSection contractId={contractId} walletAddress={walletAddress} onExited={onCancelled} />
      </Suspense>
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
      <AllocationLedgerSection commitment={commitment} contractId={contractId} walletAddress={walletAddress} actions={actions} />
      {isCooperative && (
        <button type="button" onClick={() => setShowVoucherElections((current) => !current)}>
          {showVoucherElections ? "Hide voucher elections" : "Cash/voucher elections"}
        </button>
      )}
      {isCooperative && showVoucherElections && (
        <div>
          <VoucherElectionSection
            contractId={contractId}
            tranche={1}
            releasedAmount={(BigInt(commitment.total_amount) * BigInt(commitment.advance1_bps) / 10000n).toString()}
          />
          <VoucherElectionSection
            contractId={contractId}
            tranche={2}
            releasedAmount={(BigInt(commitment.total_amount) * BigInt(commitment.advance2_bps) / 10000n).toString()}
          />
        </div>
      )}

      <dl className="party-grid">
        <div>
          <dt>{t("detail.buyer")}</dt>
          <dd>
            <AddressChip address={commitment.buyer} />
          </dd>
        </div>
        <div>
          <dt>{t("detail.cooperative")}</dt>
          <dd>
            <AddressChip address={commitment.cooperative} />
          </dd>
        </div>
        <div>
          <dt>{t("detail.warehouseOperator")}</dt>
          <dd>
            <AddressChip address={commitment.warehouse_operator} />
          </dd>
        </div>
        <div>
          <dt>{t("detail.token")}</dt>
          <dd>
            <AddressChip address={commitment.token} />
          </dd>
        </div>
        <div>
          <dt>{t("detail.totalAmount")}</dt>
          <dd>{formatTokenAmount(commitment.total_amount, undefined, intlLocale)}</dd>
        </div>
        <div>
          <dt>{t("detail.claimWindow")}</dt>
          <dd>{formatDuration(commitment.claim_window_secs, t, tPlural)}</dd>
        </div>
      </dl>

      <Suspense fallback={null}>
        <FxScenarioSection commitment={commitment} contractId={contractId} />
        <SeasonContextSection commitment={commitment} contractId={contractId} />
      </Suspense>

      {claimError && <div className="error-banner" role="alert">{claimError}</div>}
      <ActionReasons state={actionsState} names={["claim_advance_1", "claim_advance_2", "cancel", "reassign_buyer", "flag_dispute", "set_allocation"]} />

      <div ref={tranchesRef} className="tranches-scroll" role="region" aria-label={t("detail.trancheSchedule")} tabIndex={0}>
        <table className="tranches">
          <thead>
            <tr>
              <th>{t("detail.tranche")}</th>
              <th>{t("detail.share")}</th>
              <th>{t("detail.claimDeadline")}</th>
              <th>{t("detail.state")}</th>
              {isCooperative && <th>{t("detail.action")}</th>}
            </tr>
          </thead>
          <tbody>
            <tr>
              <td id={`${id}-advance1`}>{t("detail.advance1")}</td>
              <td>{formatBps(commitment.advance1_bps, percentFormatter, t)}</td>
              <td>{formatDeadline(commitment.advance1_deadline, deadlineFormatter, t)}</td>
              <td>{claimState(commitment.advance1_claimed, commitment.advance1_expired, t)}</td>
              {isCooperative && (
                <td>
                  {actions?.claim_advance_1.allowed && (
                    <button
                      type="button"
                      className="claim-button"
                      aria-describedby={`${id}-advance1`}
                      aria-busy={claimingTranche === 1}
                      onClick={() => onClaim(1)}
                      disabled={claimingTranche !== null}
                    >
                      {claimingTranche === 1 ? t("detail.claiming") : t("detail.claim")}
                    </button>
                  )}
                </td>
              )}
            </tr>
            <tr>
              <td id={`${id}-advance2`}>{t("detail.advance2")}</td>
              <td>{formatBps(commitment.advance2_bps, percentFormatter, t)}</td>
              <td>{formatDeadline(commitment.advance2_deadline, deadlineFormatter, t)}</td>
              <td>{claimState(commitment.advance2_claimed, commitment.advance2_expired, t)}</td>
              {isCooperative && (
                <td>
                  {actions?.claim_advance_2.allowed && (
                    <button
                      type="button"
                      className="claim-button"
                      aria-describedby={`${id}-advance2`}
                      aria-busy={claimingTranche === 2}
                      onClick={() => onClaim(2)}
                      disabled={claimingTranche !== null}
                    >
                      {claimingTranche === 2 ? t("detail.claiming") : t("detail.claim")}
                    </button>
                  )}
                </td>
              )}
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
