export interface SmsReceipt {
  messageId: string;
  cooperativeId: string;
  commitmentId: string;
  costMinorUnits: number;
  currency: string;
  sentAt: Date;
}

export interface SmsBudgetPolicy {
  /** Hard cap in minor units (e.g. kobo/cents) per commitment. */
  hardCapMinorUnits: number;
  /** Alert threshold ratio (0..1), e.g. 0.8 for 80%. */
  alertThresholdRatio?: number;
}

export interface SmsSpendAlert {
  type: "threshold_reached" | "hard_cap_reached";
  commitmentId: string;
  cooperativeId: string;
  currentSpendMinorUnits: number;
  hardCapMinorUnits: number;
}

export interface SmsSendCheck {
  allowed: boolean;
  reason?: string;
  currentSpendMinorUnits: number;
  remainingMinorUnits: number;
}

export class SmsSpendTracker {
  private readonly receipts: SmsReceipt[] = [];
  private readonly policies = new Map<string, SmsBudgetPolicy>();
  private readonly onAlert?: (alert: SmsSpendAlert) => void;

  constructor(opts: { onAlert?: (alert: SmsSpendAlert) => void } = {}) {
    this.onAlert = opts.onAlert;
  }

  setCommitmentPolicy(commitmentId: string, policy: SmsBudgetPolicy): void {
    this.policies.set(commitmentId, policy);
  }

  recordReceipt(receipt: SmsReceipt): void {
    if (receipt.costMinorUnits < 0) {
      throw new Error("SMS costMinorUnits cannot be negative");
    }
    this.receipts.push(receipt);

    const policy = this.policies.get(receipt.commitmentId);
    if (!policy) return;

    const spend = this.getCommitmentSpend(receipt.commitmentId);
    const thresholdRatio = policy.alertThresholdRatio ?? 0.8;
    if (spend >= policy.hardCapMinorUnits) {
      this.onAlert?.({
        type: "hard_cap_reached",
        commitmentId: receipt.commitmentId,
        cooperativeId: receipt.cooperativeId,
        currentSpendMinorUnits: spend,
        hardCapMinorUnits: policy.hardCapMinorUnits,
      });
    } else if (spend >= policy.hardCapMinorUnits * thresholdRatio) {
      this.onAlert?.({
        type: "threshold_reached",
        commitmentId: receipt.commitmentId,
        cooperativeId: receipt.cooperativeId,
        currentSpendMinorUnits: spend,
        hardCapMinorUnits: policy.hardCapMinorUnits,
      });
    }
  }

  canSend(commitmentId: string, cooperativeId: string, estimatedCostMinorUnits = 0): SmsSendCheck {
    const policy = this.policies.get(commitmentId);
    const current = this.getCommitmentSpend(commitmentId);
    if (!policy) {
      return {
        allowed: true,
        currentSpendMinorUnits: current,
        remainingMinorUnits: Number.POSITIVE_INFINITY,
      };
    }

    const remaining = Math.max(0, policy.hardCapMinorUnits - current);
    if (current + estimatedCostMinorUnits > policy.hardCapMinorUnits || current >= policy.hardCapMinorUnits) {
      this.onAlert?.({
        type: "hard_cap_reached",
        commitmentId,
        cooperativeId,
        currentSpendMinorUnits: current,
        hardCapMinorUnits: policy.hardCapMinorUnits,
      });
      return {
        allowed: false,
        reason: `SMS hard cap (${policy.hardCapMinorUnits}) reached for commitment ${commitmentId}`,
        currentSpendMinorUnits: current,
        remainingMinorUnits: remaining,
      };
    }

    return {
      allowed: true,
      currentSpendMinorUnits: current,
      remainingMinorUnits: remaining,
    };
  }

  getCommitmentSpend(commitmentId: string): number {
    return this.receipts
      .filter((r) => r.commitmentId === commitmentId)
      .reduce((sum, r) => sum + r.costMinorUnits, 0);
  }

  getCooperativeSpend(cooperativeId: string): number {
    return this.receipts
      .filter((r) => r.cooperativeId === cooperativeId)
      .reduce((sum, r) => sum + r.costMinorUnits, 0);
  }

  /** Returns spend aggregated by YYYY-MM for a cooperative. */
  getMonthlySpendByCooperative(cooperativeId: string): Record<string, number> {
    const byMonth: Record<string, number> = {};
    for (const r of this.receipts) {
      if (r.cooperativeId !== cooperativeId) continue;
      const month = r.sentAt.toISOString().slice(0, 7);
      byMonth[month] = (byMonth[month] ?? 0) + r.costMinorUnits;
    }
    return byMonth;
  }
}
