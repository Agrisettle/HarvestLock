import { useEffect, useState } from "react";
import type { AllocationMember, CommitmentDetail, RungSettings } from "../api";
import { getAllocationLedger, getRungSettings } from "../api";
import { formatTokenAmount } from "../amount";
import { useI18n } from "../i18n";
import { buildSettlementWaterfall, FINISHED_STATUSES, type WaterfallStep } from "../settlementExplainer";

const REPO_DOC_BASE = "https://github.com/Agrisettle/HarvestLock/blob/main/";
const EXPLORER_CONTRACT_BASE = "https://stellar.expert/explorer/testnet/contract/";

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
  const { t, intlLocale } = useI18n();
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

  function renderLabel(step: WaterfallStep): string {
    switch (step.id) {
      case "contractValue":
        return t("explainer.contractValue");
      case "deliveryGrade":
        return t("explainer.deliveryGrade", {
          delivered: commitment.delivered_quantity,
          contracted: commitment.contracted_quantity,
          bps: (commitment.settlement_bps / 100).toFixed(2),
        });
      case "fxAdjustment":
        return t("explainer.fxAdjustment");
      case "advance1Netting":
        return t("explainer.advance1Netting");
      case "advance2Netting":
        return t("explainer.advance2Netting");
      case "coopMargin":
        return t("explainer.coopMargin", { bps: coopMarginBps });
      case "rounding":
        return t("explainer.rounding");
      case "coopPayout":
        return t("explainer.coopPayout");
      case "memberPayouts":
        return t("explainer.memberPayouts", { count: waterfall!.memberCountPaid });
      case "buyerRefund":
        return t("explainer.buyerRefund");
    }
  }

  function formatSignedAmount(amount: bigint): string {
    if (amount < 0n) return `-${formatTokenAmount(-amount, undefined, intlLocale)}`;
    return formatTokenAmount(amount, undefined, intlLocale);
  }

  return (
    <section className="settlement-explainer" aria-labelledby="coop-settlement-explainer-heading">
      <h3 id="coop-settlement-explainer-heading">{t("explainer.heading")}</h3>
      <p className="explainer-subtitle">{t("explainer.subheading")}</p>
      <div className="tranches-scroll" role="region" aria-label={t("explainer.subheading")} tabIndex={0}>
        <table className="tranches">
          <thead>
            <tr>
              <th scope="col">{t("explainer.step")}</th>
              <th scope="col">{t("explainer.rule")}</th>
              <th scope="col">{t("explainer.amount")}</th>
            </tr>
          </thead>
          <tbody>
            {waterfall.steps.map((step) => (
              <tr key={step.id}>
                <th scope="row">{renderLabel(step)}</th>
                <td>
                  <a href={`${REPO_DOC_BASE}${step.rulePath}`} target="_blank" rel="noreferrer">
                    {step.ruleRef}
                  </a>
                  {" · "}
                  <a href={`${EXPLORER_CONTRACT_BASE}${contractId}`} target="_blank" rel="noreferrer">
                    {`${t("explainer.txLink")} (${step.txMethod})`}
                  </a>
                </td>
                <td className="mono">{formatSignedAmount(step.amount)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={2}>
                {t("explainer.totalOnChain")}
              </th>
              <td className="mono">
                <strong>{formatTokenAmount(waterfall.onChainPayoutTotal, undefined, intlLocale)}</strong>
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}
