/**
 * PRD success metrics calculation and weekly snapshots (issue #575).
 * Definitions align with docs/PRD.md "Success metrics — pilot".
 */

export interface PrdMetricsInput {
  totalCommitments: number;
  completedEndToEnd: number;
  onTimeDeliveries: number;
  totalDelivered: number;
  advancesDisbursedCount: number;
  advancesDisbursedStroops: string;
  membersAllocated: number;
  membersPaid: number;
  disputedCount: number;
  escalatedBeyondGradingCount: number;
  voucherPayoutsCount: number;
  cashPayoutsCount: number;
  vouchersRedeemedCount: number;
}

export interface MetricEntry {
  value: number | string;
  definition: string;
}

export interface PrdMetricsDashboard {
  generatedAt: string;
  metrics: {
    contractsCompletedEndToEnd: MetricEntry;
    onTimeDeliveryRate: MetricEntry;
    advancesDisbursedCount: MetricEntry;
    advancesDisbursedStroops: MetricEntry;
    memberPayoutCoverageRate: MetricEntry;
    disputeRate: MetricEntry;
    settledWithoutEscalationRate: MetricEntry;
    voucherShareRate: MetricEntry;
    cashShareRate: MetricEntry;
    voucherRedemptionRate: MetricEntry;
  };
}

const rate = (num: number, den: number) => (den <= 0 ? 0 : Number((num / den).toFixed(4)));

export function computePrdMetrics(input: PrdMetricsInput, nowIso = new Date().toISOString()): PrdMetricsDashboard {
  const totalPayouts = input.voucherPayoutsCount + input.cashPayoutsCount;
  const nonEscalated = Math.max(0, input.completedEndToEnd - input.escalatedBeyondGradingCount);
  return {
    generatedAt: nowIso,
    metrics: {
      contractsCompletedEndToEnd: {
        value: input.completedEndToEnd,
        definition: "Total commitments settled end to end.",
      },
      onTimeDeliveryRate: {
        value: rate(input.onTimeDeliveries, input.totalDelivered),
        definition: "Share of delivered commitments arriving on or before the delivery deadline.",
      },
      advancesDisbursedCount: {
        value: input.advancesDisbursedCount,
        definition: "Count of advance tranches released and claimed.",
      },
      advancesDisbursedStroops: {
        value: input.advancesDisbursedStroops,
        definition: "Total advance value disbursed in stroops.",
      },
      memberPayoutCoverageRate: {
        value: rate(input.membersPaid, input.membersAllocated),
        definition: "Share of allocated cooperative members who have received their payout.",
      },
      disputeRate: {
        value: rate(input.disputedCount, input.totalCommitments),
        definition: "Share of commitments that entered Disputed status.",
      },
      settledWithoutEscalationRate: {
        value: rate(nonEscalated, input.completedEndToEnd),
        definition: "Share of completed contracts settling without escalation beyond the operator's grading process.",
      },
      voucherShareRate: {
        value: rate(input.voucherPayoutsCount, totalPayouts),
        definition: "Share of member payouts issued as vouchers.",
      },
      cashShareRate: {
        value: rate(input.cashPayoutsCount, totalPayouts),
        definition: "Share of member payouts issued as cash.",
      },
      voucherRedemptionRate: {
        value: rate(input.vouchersRedeemedCount, input.voucherPayoutsCount),
        definition: "Share of issued vouchers redeemed.",
      },
    },
  };
}
