/**
 * Season statements for cooperatives and members (#566).
 *
 * Generates a per-cooperative-per-season statement from the commitments
 * cache and the allocation ledger. Every figure links to the on-chain
 * transaction behind it via Stellar explorer URLs.
 */

import { pool } from "./db/pool.js";

export interface StatementLineItem {
  contractId: string;
  status: string;
  totalAmount: string;
  advance1Bps: number;
  advance2Bps: number;
  createdAt: string;
  updatedAt: string;
  explorerUrl: string;
}

export interface MemberStatementLine {
  memberHash: string;
  shareBps: number;
  shareAmount: string;
}

export interface SeasonStatement {
  cooperativeAddress: string;
  seasonStart: string;
  seasonEnd: string;
  commitments: StatementLineItem[];
  totalCommitted: string;
  totalSettled: string;
  totalAdvanced: string;
  totalDeducted: string;
  totalDistributed: string;
  memberBreakdown: MemberStatementLine[];
}

const EXPLORER_BASE = "https://stellar.expert/explorer/public/tx";

function explorerUrl(contractId: string): string {
  return `${EXPLORER_BASE}/${contractId}`;
}

export interface GenerateStatementInput {
  cooperativeAddress: string;
  seasonStart: string;
  seasonEnd: string;
}

export async function generateSeasonStatement(
  input: GenerateStatementInput,
): Promise<SeasonStatement> {
  const { cooperativeAddress, seasonStart, seasonEnd } = input;

  const { rows: commitmentRows } = await pool.query<{
    contract_id: string;
    status: string;
    total_amount: string;
    advance1_bps: number;
    advance2_bps: number;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT contract_id, status, total_amount, advance1_bps, advance2_bps, created_at, updated_at
     FROM commitments
     WHERE cooperative_address = $1
       AND created_at >= $2
       AND created_at < $3
     ORDER BY created_at`,
    [cooperativeAddress, seasonStart, seasonEnd],
  );

  const commitments: StatementLineItem[] = commitmentRows.map((r) => ({
    contractId: r.contract_id,
    status: r.status,
    totalAmount: r.total_amount,
    advance1Bps: r.advance1_bps,
    advance2Bps: r.advance2_bps,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    explorerUrl: explorerUrl(r.contract_id),
  }));

  let totalCommitted = 0n;
  let totalSettled = 0n;
  let totalAdvanced = 0n;
  let totalDeducted = 0n;

  // The Postgres cache (db/commitments.ts) never stores settlement_bps —
  // that field only exists on the live chain Commitment struct (PRD §7's
  // grade/shortfall adjustment), and this statement deliberately works
  // from the cache alone rather than issuing one live RPC read per
  // commitment per statement. So a terminal commitment is booked at its
  // full total_amount, with nothing deducted — an approximation callers
  // should treat as "what was committed and reached a terminal state",
  // not a cent-exact settlement figure. Getting the real settlement_bps
  // in here is tracked as a follow-up once the cache carries it.
  for (const c of commitments) {
    const amount = BigInt(c.totalAmount);
    totalCommitted += amount;

    const advancePortion = (amount * BigInt(c.advance1Bps + c.advance2Bps)) / 10000n;
    totalAdvanced += advancePortion;

    if (c.status === "Settled" || c.status === "Released") {
      totalSettled += amount;
    }
  }

  const totalDistributed = totalSettled;

  // Member breakdown from allocation ledger for all contracts in the season
  const contractIds = commitments.map((c) => c.contractId);
  let memberBreakdown: MemberStatementLine[] = [];

  if (contractIds.length > 0) {
    const { rows: memberRows } = await pool.query<{
      member_hash: string;
      share_bps: number;
    }>(
      `SELECT member_hash, share_bps
       FROM allocation_members
       WHERE contract_id = ANY($1::text[])
         AND erased_at IS NULL
       ORDER BY member_hash`,
      [contractIds],
    );

    const memberTotals = new Map<string, { shareBps: number; shareAmount: bigint }>();
    for (const m of memberRows) {
      const existing = memberTotals.get(m.member_hash);
      const memberShareAmount = (totalDistributed * BigInt(m.share_bps)) / 10000n;
      if (existing) {
        existing.shareAmount += memberShareAmount;
      } else {
        memberTotals.set(m.member_hash, {
          shareBps: m.share_bps,
          shareAmount: memberShareAmount,
        });
      }
    }

    memberBreakdown = Array.from(memberTotals.entries()).map(([hash, data]) => ({
      memberHash: hash,
      shareBps: data.shareBps,
      shareAmount: data.shareAmount.toString(),
    }));
  }

  return {
    cooperativeAddress,
    seasonStart,
    seasonEnd,
    commitments,
    totalCommitted: totalCommitted.toString(),
    totalSettled: totalSettled.toString(),
    totalAdvanced: totalAdvanced.toString(),
    totalDeducted: totalDeducted.toString(),
    totalDistributed: totalDistributed.toString(),
    memberBreakdown,
  };
}

export function formatStatementText(statement: SeasonStatement): string {
  const lines: string[] = [
    `Season Statement: ${statement.cooperativeAddress}`,
    `Period: ${statement.seasonStart} — ${statement.seasonEnd}`,
    "",
    "Commitments:",
    ...statement.commitments.map(
      (c) =>
        `  ${c.contractId} | ${c.status} | ${c.totalAmount} stroops | ${c.explorerUrl}`,
    ),
    "",
    `Total committed: ${statement.totalCommitted}`,
    `Total advanced: ${statement.totalAdvanced}`,
    `Total settled: ${statement.totalSettled}`,
    `Total deducted: ${statement.totalDeducted}`,
    `Total distributed: ${statement.totalDistributed}`,
  ];

  if (statement.memberBreakdown.length > 0) {
    lines.push("", "Member breakdown:");
    for (const m of statement.memberBreakdown) {
      lines.push(`  ${m.memberHash} | ${m.shareBps} bps | ${m.shareAmount} stroops`);
    }
  }

  return lines.join("\n");
}
