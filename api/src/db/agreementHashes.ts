import { pool } from "./pool.js";

/** Records (or refreshes) which canonical-terms hash a commitment's agreement PDF was last generated with (#556). */
export async function upsertAgreementHash(contractId: string, termsHash: string, locale: string): Promise<void> {
  await pool.query(
    `INSERT INTO agreement_hashes (contract_id, terms_hash, locale)
     VALUES ($1, $2, $3)
     ON CONFLICT (contract_id) DO UPDATE SET
       terms_hash = EXCLUDED.terms_hash,
       locale = EXCLUDED.locale,
       generated_at = now()`,
    [contractId, termsHash, locale],
  );
}

/** The commitment a previously-generated agreement's terms hash belongs to, or null if no agreement with that hash was ever generated. */
export async function findContractIdByTermsHash(termsHash: string): Promise<string | null> {
  const { rows } = await pool.query<{ contract_id: string }>(
    "SELECT contract_id FROM agreement_hashes WHERE terms_hash = $1",
    [termsHash],
  );
  return rows[0]?.contract_id ?? null;
}
