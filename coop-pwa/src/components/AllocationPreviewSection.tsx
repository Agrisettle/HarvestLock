import { useMemo } from "react";
import type { AllocationMember } from "../api";
import { previewAllocationScenarios, defaultScenarios, type DeliveryScenarioId } from "../allocationPreview";
import { formatTokenAmount } from "../amount";
import { useI18n, type TranslationKey } from "../i18n";

const SCENARIO_LABEL_KEY: Record<DeliveryScenarioId, TranslationKey> = {
  fullDelivery: "allocationPreview.scenario.fullDelivery",
  partialDelivery: "allocationPreview.scenario.partialDelivery",
  gradeDowngrade: "allocationPreview.scenario.gradeDowngrade",
};

/**
 * #565: each member's expected naira amount under full delivery, partial
 * delivery and a grade downgrade, computed from the draft rows the lead is
 * about to sign into `set_allocation` -- not the already-recorded ledger
 * (AllocationLedgerSection shows that separately once it exists). Reuses
 * the exact rounding rule the contract applies, via allocationPreview.ts;
 * see that file's doc comment for why it's a copy of
 * api/src/payouts/payouts.ts's splitLargestRemainder rather than an
 * import.
 */
export function AllocationPreviewSection({
  totalAmount,
  currentSettlementBps,
  draftMembers,
}: {
  /** Contract's total_amount, as a decimal string (same convention as CommitmentDetail). */
  totalAmount: string;
  /** commitment.settlement_bps, if already set (used as the "full delivery" rate instead of a flat 10000). */
  currentSettlementBps?: number;
  draftMembers: { memberHash: string; shareBps: number }[];
}) {
  const { t, intlLocale } = useI18n();

  const validMembers = useMemo<AllocationMember[]>(
    () =>
      draftMembers
        .filter((m) => m.memberHash.length > 0 && Number.isInteger(m.shareBps) && m.shareBps > 0)
        .map((m) => ({ memberHash: m.memberHash, shareBps: m.shareBps })),
    [draftMembers],
  );

  const previews = useMemo(() => {
    let total: bigint;
    try {
      total = BigInt(totalAmount || "0");
    } catch {
      return [];
    }
    if (validMembers.length === 0 || total <= 0n) return [];
    return previewAllocationScenarios(total, validMembers, defaultScenarios(currentSettlementBps));
  }, [totalAmount, validMembers, currentSettlementBps]);

  if (previews.length === 0) return null;

  return (
    <div className="allocation-preview">
      <h3>{t("allocationPreview.heading")}</h3>
      <p>{t("allocationPreview.intro")}</p>
      <table className="allocation-preview-table">
        <caption>{t("allocationPreview.caption")}</caption>
        <thead>
          <tr>
            <th>{t("allocationPreview.member")}</th>
            {previews.map((preview) => (
              <th key={preview.scenario}>{t(SCENARIO_LABEL_KEY[preview.scenario])}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {previews[0]!.rows.map((_, rowIndex) => {
            const memberHash = previews[0]!.rows[rowIndex]!.memberHash;
            return (
              <tr key={memberHash}>
                <td className="allocation-hash">{`${memberHash.slice(0, 12)}…`}</td>
                {previews.map((preview) => {
                  const row = preview.rows[rowIndex]!;
                  return (
                    <td key={preview.scenario} className={row.gotRemainder ? "allocation-preview-remainder" : undefined}>
                      {formatTokenAmount(row.amount, undefined, intlLocale)}
                      {row.gotRemainder && (
                        <span className="allocation-preview-remainder-tag"> {t("allocationPreview.remainderTag")}</span>
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
          <tr className="allocation-preview-cooperative-row">
            <td>{t("allocationPreview.cooperativeKeeps")}</td>
            {previews.map((preview) => (
              <td key={preview.scenario}>{formatTokenAmount(preview.cooperativeRemainder, undefined, intlLocale)}</td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
  );
}
