import { withRetry } from "./retry.js";

export type KeeperMethod = "expire" | "sweep";

export interface KeeperCandidate {
  contractId: string;
  method: KeeperMethod;
  dueAt: Date;
}

export interface SimulationOutcome {
  willSucceed: boolean;
  estimatedFeeStroops: number;
  error?: string;
}

export interface KeeperClient {
  simulate(candidate: KeeperCandidate): Promise<SimulationOutcome>;
  submit(candidate: KeeperCandidate): Promise<{ txHash: string; feeStroops: number }>;
}

export interface KeeperConfig {
  maxTxPerDay: number;
  maxFeeStroopsPerDay: number;
}

export interface KeeperActionRecord {
  contractId: string;
  method: KeeperMethod;
  status: "submitted" | "skipped_simulation_failed" | "skipped_budget_exceeded";
  txHash?: string;
  feeStroops?: number;
  reason?: string;
}

export interface KeeperRunReport {
  date: string;
  submittedCount: number;
  skippedSimulationFailedCount: number;
  skippedBudgetExceededCount: number;
  totalFeeStroops: number;
  actions: KeeperActionRecord[];
}

export async function runPermissionlessKeeper(params: {
  candidates: KeeperCandidate[];
  client: KeeperClient;
  config: KeeperConfig;
  now?: Date;
  alreadyUsedTxToday?: number;
  alreadyUsedFeeStroopsToday?: number;
}): Promise<KeeperRunReport> {
  const {
    candidates,
    client,
    config,
    now = new Date(),
    alreadyUsedTxToday = 0,
    alreadyUsedFeeStroopsToday = 0,
  } = params;

  let usedTx = alreadyUsedTxToday;
  let usedFee = alreadyUsedFeeStroopsToday;
  let submittedCount = 0;
  let skippedSimulationFailedCount = 0;
  let skippedBudgetExceededCount = 0;
  let totalFeeStroops = 0;
  const actions: KeeperActionRecord[] = [];

  for (const candidate of candidates) {
    if (candidate.dueAt.getTime() > now.getTime()) {
      continue;
    }

    if (usedTx >= config.maxTxPerDay) {
      skippedBudgetExceededCount++;
      actions.push({
        contractId: candidate.contractId,
        method: candidate.method,
        status: "skipped_budget_exceeded",
        reason: "Daily transaction cap reached",
      });
      continue;
    }

    const sim = await withRetry(() => client.simulate(candidate), { attempts: 2, baseDelayMs: 10 });
    if (!sim.willSucceed) {
      skippedSimulationFailedCount++;
      actions.push({
        contractId: candidate.contractId,
        method: candidate.method,
        status: "skipped_simulation_failed",
        reason: sim.error ?? "Simulation failed",
      });
      continue;
    }

    if (usedFee + sim.estimatedFeeStroops > config.maxFeeStroopsPerDay) {
      skippedBudgetExceededCount++;
      actions.push({
        contractId: candidate.contractId,
        method: candidate.method,
        status: "skipped_budget_exceeded",
        reason: "Daily fee budget exceeded",
      });
      continue;
    }

    const res = await withRetry(() => client.submit(candidate), { attempts: 2, baseDelayMs: 10 });
    usedTx += 1;
    usedFee += res.feeStroops;
    submittedCount += 1;
    totalFeeStroops += res.feeStroops;
    actions.push({
      contractId: candidate.contractId,
      method: candidate.method,
      status: "submitted",
      txHash: res.txHash,
      feeStroops: res.feeStroops,
    });
  }

  return {
    date: now.toISOString().slice(0, 10),
    submittedCount,
    skippedSimulationFailedCount,
    skippedBudgetExceededCount,
    totalFeeStroops,
    actions,
  };
}
