import type { AllocationMember, CommitmentDetail, RungSettings } from "./api";

export const FINISHED_STATUSES = new Set(["Settled", "Cancelled", "Defaulted", "Forfeited"]);

export interface WaterfallStep {
  id:
    | "contractValue"
    | "deliveryGrade"
    | "fxAdjustment"
    | "advance1Netting"
    | "advance2Netting"
    | "coopMargin"
    | "rounding"
    | "coopPayout"
    | "memberPayouts"
    | "buyerRefund";
  labelKey: string;
  amount: bigint;
  ruleRef: string;
  rulePath: string;
  txMethod: string;
}

export interface SettlementWaterfall {
  status: string;
  steps: WaterfallStep[];
  coopPayout: bigint;
  memberPayoutsTotal: bigint;
  memberCountPaid: number;
  buyerRefund: bigint;
  advancesPaid: bigint;
  /** Exact sum of all on-chain payouts (advances + final coop + members + buyer refund). */
  onChainPayoutTotal: bigint;
  /** Sum of waterfall adjustments from contractValue to final payouts. */
  waterfallTotal: bigint;
}

export function buildSettlementWaterfall(
  commitment: CommitmentDetail,
  rungSettings?: RungSettings | null,
  allocationMembers?: AllocationMember[] | null,
): SettlementWaterfall | null {
  if (!FINISHED_STATUSES.has(commitment.status)) return null;

  const totalAmount = BigInt(commitment.total_amount);
  const adv1Claimed = commitment.advance1_claimed ? (totalAmount * BigInt(commitment.advance1_bps)) / 10_000n : 0n;
  const adv2Claimed = commitment.advance2_claimed ? (totalAmount * BigInt(commitment.advance2_bps)) / 10_000n : 0n;
  const advancesPaid = adv1Claimed + adv2Claimed;

  const steps: WaterfallStep[] = [
    {
      id: "contractValue",
      labelKey: "explainer.contractValue",
      amount: totalAmount,
      ruleRef: "initialize()",
      rulePath: "docs/contract-glossary.md#status",
      txMethod: "initialize",
    },
  ];

  if (commitment.status === "Settled") {
    const settlementBps = commitment.settlement_bps > 0 ? commitment.settlement_bps : 10_000;
    const deliveryAdjusted = (totalAmount * BigInt(settlementBps)) / 10_000n;
    const deliveryDelta = deliveryAdjusted - totalAmount;

    if (deliveryDelta !== 0n) {
      steps.push({
        id: "deliveryGrade",
        labelKey: "explainer.deliveryGrade",
        amount: deliveryDelta,
        ruleRef: "confirm_delivery()",
        rulePath: "docs/contract-glossary.md#status",
        txMethod: "confirm_delivery",
      });
    }

    let grossPayable = deliveryAdjusted;
    if (commitment.fx_resolved) {
      const fxTarget = BigInt(commitment.fx_adjusted_total);
      const fxDelta = fxTarget - deliveryAdjusted;
      if (fxDelta !== 0n) {
        steps.push({
          id: "fxAdjustment",
          labelKey: "explainer.fxAdjustment",
          amount: fxDelta,
          ruleRef: "resolve_fx_shortfall()",
          rulePath: "docs/contract-glossary.md#error",
          txMethod: "resolve_fx_shortfall",
        });
      }
      grossPayable = fxTarget;
    }

    if (adv1Claimed > 0n) {
      steps.push({
        id: "advance1Netting",
        labelKey: "explainer.advance1Netting",
        amount: -adv1Claimed,
        ruleRef: "claim_advance_1()",
        rulePath: "docs/contract-glossary.md#status",
        txMethod: "claim_advance_1",
      });
    }
    if (adv2Claimed > 0n) {
      steps.push({
        id: "advance2Netting",
        labelKey: "explainer.advance2Netting",
        amount: -adv2Claimed,
        ruleRef: "claim_advance_2()",
        rulePath: "docs/contract-glossary.md#status",
        txMethod: "claim_advance_2",
      });
    }

    const netSettlement = grossPayable > advancesPaid ? grossPayable - advancesPaid : 0n;
    const rung = rungSettings?.transparencyRung ?? 1;
    const coopMarginBps = rung === 3 ? (rungSettings?.coopMarginBps ?? 0) : 0;
    const directPayoutsActive =
      (rung === 2 && Boolean(rungSettings?.rung2Active)) || rung === 3;

    let coopPayout = netSettlement;
    let memberPayoutsTotal = 0n;
    let memberCountPaid = 0;

    if (directPayoutsActive && allocationMembers && allocationMembers.length > 0) {
      const coopMargin = rung === 3 ? (netSettlement * BigInt(coopMarginBps)) / 10_000n : 0n;
      const memberPool = netSettlement - coopMargin;

      if (rung === 3 && coopMargin > 0n) {
        steps.push({
          id: "coopMargin",
          labelKey: "explainer.coopMargin",
          amount: coopMargin,
          ruleRef: "settle() [Rung 3]",
          rulePath: "docs/PRD.md#49-staged-disbursement--the-transparency-ladder",
          txMethod: "settle",
        });
      }

      for (const member of allocationMembers) {
        const hasRoute = member.hasPayoutRoute ?? Boolean(member.payoutAddress);
        if (rung === 2 && !hasRoute) continue;
        const share = (memberPool * BigInt(member.shareBps)) / 10_000n;
        memberPayoutsTotal += share;
        if (share > 0n) memberCountPaid += 1;
      }

      const roundingRemainder = memberPool - memberPayoutsTotal;
      if (roundingRemainder > 0n) {
        steps.push({
          id: "rounding",
          labelKey: "explainer.rounding",
          amount: roundingRemainder,
          ruleRef: "settle() [rounding]",
          rulePath: "docs/contract-glossary.md#status",
          txMethod: "settle",
        });
      }

      coopPayout = coopMargin + roundingRemainder;
    }

    if (coopPayout > 0n) {
      steps.push({
        id: "coopPayout",
        labelKey: "explainer.coopPayout",
        amount: coopPayout,
        ruleRef: "settle()",
        rulePath: "docs/contract-glossary.md#status",
        txMethod: "settle",
      });
    }

    if (memberPayoutsTotal > 0n) {
      steps.push({
        id: "memberPayouts",
        labelKey: "explainer.memberPayouts",
        amount: memberPayoutsTotal,
        ruleRef: "settle() [direct]",
        rulePath: "docs/PRD.md#49-staged-disbursement--the-transparency-ladder",
        txMethod: "settle",
      });
    }

    const buyerRefund = totalAmount > grossPayable ? totalAmount - grossPayable : 0n;
    if (buyerRefund > 0n) {
      steps.push({
        id: "buyerRefund",
        labelKey: "explainer.buyerRefund",
        amount: buyerRefund,
        ruleRef: "settle() [refund]",
        rulePath: "docs/contract-glossary.md#status",
        txMethod: "settle",
      });
    }

    const onChainPayoutTotal = advancesPaid + coopPayout + memberPayoutsTotal + buyerRefund;
    return {
      status: commitment.status,
      steps,
      coopPayout,
      memberPayoutsTotal,
      memberCountPaid,
      buyerRefund,
      advancesPaid,
      onChainPayoutTotal,
      waterfallTotal: onChainPayoutTotal,
    };
  }

  if (adv1Claimed > 0n) {
    steps.push({
      id: "advance1Netting",
      labelKey: "explainer.advance1Netting",
      amount: -adv1Claimed,
      ruleRef: "claim_advance_1()",
      rulePath: "docs/contract-glossary.md#status",
      txMethod: "claim_advance_1",
    });
  }
  if (adv2Claimed > 0n) {
    steps.push({
      id: "advance2Netting",
      labelKey: "explainer.advance2Netting",
      amount: -adv2Claimed,
      ruleRef: "claim_advance_2()",
      rulePath: "docs/contract-glossary.md#status",
      txMethod: "claim_advance_2",
    });
  }

  const remainingEscrow = totalAmount > advancesPaid ? totalAmount - advancesPaid : 0n;
  let coopPayout = 0n;
  let buyerRefund = 0n;

  if (commitment.status === "Defaulted") {
    coopPayout = remainingEscrow;
    if (coopPayout > 0n) {
      steps.push({
        id: "coopPayout",
        labelKey: "explainer.coopPayout",
        amount: coopPayout,
        ruleRef: "expire_remainder_window()",
        rulePath: "docs/contract-glossary.md#status",
        txMethod: "expire_remainder_window",
      });
    }
  } else {
    // Cancelled or Forfeited: remaining escrow returns to buyer
    buyerRefund = remainingEscrow;
    if (buyerRefund > 0n) {
      steps.push({
        id: "buyerRefund",
        labelKey: "explainer.buyerRefund",
        amount: buyerRefund,
        ruleRef: commitment.status === "Cancelled" ? "cancel()" : "reclaim_on_nondelivery()",
        rulePath: "docs/contract-glossary.md#status",
        txMethod: commitment.status === "Cancelled" ? "cancel" : "reclaim_on_nondelivery",
      });
    }
  }

  const onChainPayoutTotal = advancesPaid + coopPayout + buyerRefund;
  return {
    status: commitment.status,
    steps,
    coopPayout,
    memberPayoutsTotal: 0n,
    memberCountPaid: 0,
    buyerRefund,
    advancesPaid,
    onChainPayoutTotal,
    waterfallTotal: onChainPayoutTotal,
  };
}
