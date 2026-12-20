import { useEffect, useState } from "react";
import type { AllocationMember, CommitmentDetail, RungSettings } from "../api";
import { getAllocationLedger, getRungSettings } from "../api";
import { formatTokenAmount } from "../amount";
import { buildSettlementWaterfall, FINISHED_STATUSES, type WaterfallStep } from "../settlementExplainer";

const REPO_DOC_BASE = "https://github.com/Agrisettle/HarvestLock/blob/main/";
const EXPLORER_CONTRACT_BASE = "https://stellar.expert/explorer/testnet/contract/";

function stepLabel(
  step: WaterfallStep,
  commitment: CommitmentDetail,
  coopMarginBps: number,
  memberCountPaid: number,
): string {
  switch (step.id) {
    case "contractValue":
      return "Original contract value";
    case "deliveryGrade":
      return `Delivery & grade adjustment (${commitment.delivered_quantity}/${commitment.contracted_quantity} units, ${(
        commitment.settlement_bps / 100
      ).toFixed(2)}% settlement rate)`;
    case "fxAdjustment":
      return "FX oracle conversion adjustment";
    case "advance1Netting":
      return "Advance 1 already claimed (netted)";
    case "advance2Netting":
      return "Advance 2 already claimed (netted)";
    case "coopMargin":
      return `Cooperative service margin (${coopMarginBps} bps)`;
    case "rounding":
      return "Integer rounding remainder";
    case "coopPayout":
      return "Final payout to cooperative";
    case "memberPayouts":
      return `Direct payouts to ${memberCountPaid} member(s)`;
    case "buyerRefund":
      return "Refunded / returned to buyer";
  }
}

function formatSignedAmount(amount: bigint): string {
  if (amount < 0n) return `-${formatTokenAmount(-amount)}`;
  return formatTokenAmount(amount);
}

export function SettlementExplainer({
  commitment,
  contractId,
  initialRungSettings,
  initialAllocationMembers,
}: {
  commitment: CommitmentDetail;
  contractId: string;
  initialRungSettings?: RungSettings | null;
  initialAllocationMembers?: AllocationMember[] | null;
}) {
  const [rungSettings, setRungSettings] = useState<RungSettings | null>(initialRungSettings ?? null);
  const [allocationMembers, setAllocationMembers] = useState<AllocationMember[] | null>(
    initialAllocationMembers ?? null,
  );

  const isFinished = FINISHED_STATUSES.has(commitment.status);

  useEffect(() => {
    if (!isFinished) return;
    if (initialRungSettings === undefined) {
      getRungSettings(contractId)
        .then(setRungSettings)
        .catch(() => {});
    }
    if (initialAllocationMembers === undefined) {
      getAllocationLedger(contractId)
        .then(setAllocationMembers)
        .catch(() => {});
    }
  }, [contractId, isFinished, initialRungSettings, initialAllocationMembers]);

  const waterfall = buildSettlementWaterfall(commitment, rungSettings, allocationMembers);
  if (!waterfall) return null;

  const coopMarginBps = rungSettings?.coopMarginBps ?? 0;

  return (
    <section className="settlement-explainer" aria-labelledby="settlement-explainer-heading">
      <h3 id="settlement-explainer-heading">Settlement Explainer</h3>
      <p className="explainer-subtitle">Plain-language waterfall from contract value to final payouts</p>
      <div className="tranches-scroll" role="region" aria-label="Settlement waterfall" tabIndex={0}>
        <table className="tranches">
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col">Contract rule</th>
              <th scope="col">Amount</th>
            </tr>
          </thead>
          <tbody>
            {waterfall.steps.map((step) => (
              <tr key={step.id}>
                <th scope="row">{stepLabel(step, commitment, coopMarginBps, waterfall.memberCountPaid)}</th>
                <td>
                  <a href={`${REPO_DOC_BASE}${step.rulePath}`} target="_blank" rel="noreferrer">
                    {step.ruleRef}
                  </a>{" "}
                  ·{" "}
                  <a href={`${EXPLORER_CONTRACT_BASE}${contractId}`} target="_blank" rel="noreferrer">
                    View contract &amp; tx ({step.txMethod})
                  </a>
                </td>
                <td className="mono">{formatSignedAmount(step.amount)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={2}>
                Total on-chain payouts
              </th>
              <td className="mono">
                <strong>{formatTokenAmount(waterfall.onChainPayoutTotal)}</strong>
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}
