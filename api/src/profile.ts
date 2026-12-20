import { pool } from "./db/pool.js";
import { getStanding } from "./db/reputation.js";
import { isProfilePublic, setProfileVisibility, type PartyRole } from "./db/profileVisibility.js";

/**
 * Public reputation profile for cooperatives and buyers (#569): completed
 * commitments, on-time rate, disputes and their outcomes, and a link to
 * each completed commitment — built only from `commitments` and
 * `party_standing`, the same two tables the rest of the reputation system
 * already reads, so "profile figures match the reputation engine" (the
 * issue's own acceptance criterion) holds by construction rather than by a
 * separate aggregate this module would have to keep in sync.
 */

export interface PublicProfile {
  address: string;
  role: PartyRole;
  completedCommitments: number;
  onTimeRate: number | null;
  disputesWon: number;
  disputesLost: number;
  cancellations: number;
  strikeCount: number;
  barred: boolean;
  rulesVersion: string | null;
  score: number | null;
  /** Contract IDs only -- no counterparty address, amount or any other PII. */
  completedCommitmentContractIds: string[];
}

export class ProfileNotPublicError extends Error {
  constructor(address: string) {
    super(`${address}'s reputation profile is not public`);
    this.name = "ProfileNotPublicError";
  }
}

async function completedCommitmentContractIds(address: string, role: PartyRole): Promise<string[]> {
  const column = role === "buyer" ? "buyer_address" : "cooperative_address";
  const { rows } = await pool.query<{ contract_id: string }>(
    `SELECT contract_id FROM commitments WHERE ${column} = $1 AND status = 'Settled' ORDER BY created_at DESC`,
    [address],
  );
  return rows.map((r) => r.contract_id);
}

/**
 * Throws `ProfileNotPublicError` when the address has opted out (or, for a
 * cooperative, never opted in) — callers turn that into a 403, same as
 * every other authorization failure in this API.
 */
export async function getPublicProfile(address: string, role: PartyRole): Promise<PublicProfile> {
  if (!(await isProfilePublic(address, role))) throw new ProfileNotPublicError(address);

  const [standing, contractIds] = await Promise.all([
    getStanding(address),
    completedCommitmentContractIds(address, role),
  ]);

  const completedCommitments = contractIds.length;
  const onTimeDeliveryCount = standing?.on_time_delivery_count ?? 0;
  const onTimeRate = completedCommitments > 0 ? onTimeDeliveryCount / completedCommitments : null;

  return {
    address,
    role,
    completedCommitments,
    onTimeRate,
    disputesWon: standing?.disputes_won ?? 0,
    disputesLost: standing?.disputes_lost ?? 0,
    cancellations: standing?.cancellations ?? 0,
    strikeCount: standing?.strike_count ?? 0,
    barred: standing?.barred ?? false,
    rulesVersion: standing?.rules_version ?? null,
    score: standing?.score ?? null,
    completedCommitmentContractIds: contractIds,
  };
}

export { setProfileVisibility, type PartyRole };
