import { pool } from "./pool.js";

/**
 * Public reputation profile opt-in/opt-out (#569). No row for an address
 * means the role's documented default: buyers public, cooperatives
 * private ("opt-in for cooperatives; buyers' record public by default
 * (configurable)" — the issue's own wording). See migration
 * 021_reputation_v2.sql for why `role` is stored explicitly: nothing else
 * in this schema tracks it.
 */

export type PartyRole = "cooperative" | "buyer";

export interface ProfileVisibilityRow {
  address: string;
  role: PartyRole;
  public: boolean;
}

const DEFAULT_PUBLIC: Record<PartyRole, boolean> = { cooperative: false, buyer: true };

export async function isProfilePublic(address: string, role: PartyRole): Promise<boolean> {
  const { rows } = await pool.query<{ public: boolean }>(
    "SELECT public FROM profile_visibility WHERE address = $1",
    [address],
  );
  return rows[0]?.public ?? DEFAULT_PUBLIC[role];
}

export async function setProfileVisibility(address: string, role: PartyRole, isPublic: boolean): Promise<ProfileVisibilityRow> {
  const { rows } = await pool.query<ProfileVisibilityRow>(
    `INSERT INTO profile_visibility (address, role, public)
     VALUES ($1, $2, $3)
     ON CONFLICT (address) DO UPDATE SET role = EXCLUDED.role, public = EXCLUDED.public
     RETURNING *`,
    [address, role, isPublic],
  );
  return rows[0]!;
}
