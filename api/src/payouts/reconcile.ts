import { pool } from "../db/pool.js";
import { getCommitment, type Commitment } from "../stellar/client.js";
import { listPayouts, share, type Tranche } from "./payouts.js";
import type { PayoutAdapter, ProviderPayment } from "./sdp.js";

export type MismatchKind =
  | "unpaid_member"
  | "unknown_payout"
  | "missing_at_provider"
  | "status_mismatch"
  | "amount_mismatch"
  | "payout_without_settlement";

export interface Mismatch {
  kind: MismatchKind;
  tranche?: Tranche;
  memberId?: string;
  payoutId?: string;
  externalId?: string;
  detail: string;
}

export interface ReconcileInput {
  /** Tranches the chain shows as released. total is null when it cannot be derived. */
  released: { tranche: Tranche; total: bigint | null; releasedAt: Date }[];
  members: { id: string; shareBps: number }[];
  payouts: { id: string; memberId: string; tranche: Tranche; amount: string; status: string; externalId: string | null }[];
  provider: ProviderPayment[];
  now: Date;
  unpaidAfterDays: number;
}

export function reconcile({ released, members, payouts, provider, now, unpaidAfterDays }: ReconcileInput): Mismatch[] {
  const out: Mismatch[] = [];
  const settled = ["paid", "paid_cash", "returned"];

  for (const r of released) {
    const overdue = now.getTime() - r.releasedAt.getTime() >= unpaidAfterDays * 86_400_000;
    for (const m of members) {
      const p = payouts.find((x) => x.memberId === m.id && x.tranche === r.tranche);
      const expected = r.total === null ? null : share(r.total, m.shareBps);
      if (p && expected !== null && BigInt(p.amount) !== expected) {
        const detail = `recorded ${p.amount}, chain share is ${expected}`;
        out.push({ kind: "amount_mismatch", tranche: r.tranche, memberId: m.id, payoutId: p.id, detail });
      }
      if (overdue && m.shareBps > 0 && expected !== 0n && (!p || !settled.includes(p.status))) {
        const detail = p ? `still ${p.status}` : "no payout was created";
        out.push({ kind: "unpaid_member", tranche: r.tranche, memberId: m.id, payoutId: p?.id, detail });
      }
    }
  }

  const byExternal = new Map(provider.map((p) => [p.externalId, p]));
  const memberIds = new Set(members.map((m) => m.id));
  for (const p of payouts) {
    const where = { tranche: p.tranche, memberId: p.memberId, payoutId: p.id };
    if (!memberIds.has(p.memberId)) {
      out.push({ kind: "unknown_payout", ...where, detail: "payout to someone who is not a member of this commitment" });
    }
    if (!released.some((r) => r.tranche === p.tranche)) {
      out.push({ kind: "payout_without_settlement", ...where, detail: `${p.tranche} is not released on chain` });
    }
    if (!p.externalId) continue;
    const remote = byExternal.get(p.externalId);
    if (!remote) {
      out.push({ kind: "missing_at_provider", ...where, externalId: p.externalId, detail: "the provider has no such payment" });
      continue;
    }
    if ((remote.status === "paid") !== (p.status === "paid")) {
      const detail = `provider says ${remote.status}, records say ${p.status}`;
      out.push({ kind: "status_mismatch", ...where, externalId: p.externalId, detail });
    }
    if (remote.amount !== p.amount) {
      const detail = `provider has ${remote.amount}, records have ${p.amount}`;
      out.push({ kind: "amount_mismatch", ...where, externalId: p.externalId, detail });
    }
  }

  const known = new Set(payouts.map((p) => p.externalId));
  for (const remote of provider) {
    // A withdrawn or failed payment moved no money and is expected to have no record.
    if (!known.has(remote.externalId) && remote.status !== "cancelled" && remote.status !== "failed") {
      const detail = `provider payment of ${remote.amount} (${remote.status}) matches no payout`;
      out.push({ kind: "unknown_payout", externalId: remote.externalId, detail });
    }
  }
  return out;
}

export function releasedTranches(c: Commitment, releasedAt: Date): ReconcileInput["released"] {
  const released: ReconcileInput["released"] = [];
  const at = (bps: number) => (c.total_amount * BigInt(bps)) / 10_000n;
  if (c.advance1_claimed) released.push({ tranche: "advance1", total: at(c.advance1_bps), releasedAt });
  if (c.advance2_claimed) released.push({ tranche: "advance2", total: at(c.advance2_bps), releasedAt });
  // The remainder depends on grade and FX settlement, so only its presence is checked.
  if (c.status === "Settled") released.push({ tranche: "remainder", total: null, releasedAt });
  return released;
}

/** Reconciles one commitment and stores today's report. */
export async function reconcileCommitment(
  contractId: string,
  adapter: PayoutAdapter,
  { now = new Date(), readChain = getCommitment, unpaidAfterDays = Number(process.env.PAYOUT_UNPAID_DAYS ?? 3) } = {},
) {
  const chain = await readChain(contractId);
  const members = (
    await pool.query<{ id: string; shareBps: number }>(
      `SELECT id, share_bps AS "shareBps" FROM allocation_members WHERE contract_id = $1`,
      [contractId],
    )
  ).rows;
  const payouts = await listPayouts(contractId);
  // The chain keeps no release time, so age runs from the first payout or the first report showing a release.
  const firstReport = (
    await pool.query<{ at: Date | null }>(
      `SELECT min(created_at) AS at FROM reconciliation_reports
       WHERE contract_id = $1 AND jsonb_array_length(report->'released') > 0`,
      [contractId],
    )
  ).rows[0]?.at;
  const seen = [firstReport, payouts[0]?.created_at, now].filter((d): d is Date => !!d);
  const released = releasedTranches(chain, new Date(Math.min(...seen.map((d) => d.getTime()))));
  const mismatches = reconcile({
    released,
    members,
    payouts: payouts.map((p) => ({
      id: p.id,
      memberId: p.member_id,
      tranche: p.tranche,
      amount: p.amount,
      status: p.status,
      externalId: p.external_id,
    })),
    provider: await adapter.list(contractId),
    now,
    unpaidAfterDays,
  });
  const report = {
    contractId,
    generatedAt: now.toISOString(),
    released: released.map((r) => ({ tranche: r.tranche, total: r.total?.toString() ?? null })),
    members: members.length,
    payouts: payouts.length,
    mismatches,
  };
  await pool.query(
    `INSERT INTO reconciliation_reports (contract_id, day, report, created_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (contract_id, day) DO UPDATE SET report = excluded.report`,
    [contractId, now.toISOString().slice(0, 10), JSON.stringify(report), now],
  );
  return report;
}
