import { pool } from "./pool.js";

export type TransparencyRung = 1 | 2 | 3;

export interface RungSettingsRow {
  contract_id: string;
  transparency_rung: TransparencyRung;
  coop_margin_bps: number;
  rung2_coop_consented: boolean;
  rung2_buyer_consented: boolean;
  rung2_coop_signed_at: string | null;
  rung2_buyer_signed_at: string | null;
  updated_at: string;
}

export async function getRungSettings(contractId: string): Promise<RungSettingsRow> {
  const { rows } = await pool.query<RungSettingsRow>(
    "SELECT * FROM commitment_rung_settings WHERE contract_id = $1",
    [contractId],
  );
  if (rows[0]) return rows[0];
  return {
    contract_id: contractId,
    transparency_rung: 1,
    coop_margin_bps: 0,
    rung2_coop_consented: false,
    rung2_buyer_consented: false,
    rung2_coop_signed_at: null,
    rung2_buyer_signed_at: null,
    updated_at: new Date(0).toISOString(),
  };
}

export async function upsertRungSettings(opts: {
  contractId: string;
  transparencyRung: TransparencyRung;
  coopMarginBps: number;
}): Promise<RungSettingsRow> {
  const { rows } = await pool.query<RungSettingsRow>(
    `INSERT INTO commitment_rung_settings (contract_id, transparency_rung, coop_margin_bps)
     VALUES ($1, $2, $3)
     ON CONFLICT (contract_id) DO UPDATE SET
       transparency_rung = EXCLUDED.transparency_rung,
       coop_margin_bps = EXCLUDED.coop_margin_bps,
       updated_at = now()
     RETURNING *`,
    [opts.contractId, opts.transparencyRung, opts.coopMarginBps],
  );
  const row = rows[0];
  if (!row) throw new Error(`upsert of rung settings for ${opts.contractId} returned no row`);
  return row;
}

export async function recordRung2Consent(opts: {
  contractId: string;
  role: "cooperative" | "buyer";
}): Promise<RungSettingsRow> {
  const isCoop = opts.role === "cooperative";
  const { rows } = await pool.query<RungSettingsRow>(
    `INSERT INTO commitment_rung_settings (
       contract_id,
       transparency_rung,
       rung2_coop_consented,
       rung2_buyer_consented,
       rung2_coop_signed_at,
       rung2_buyer_signed_at
     )
     VALUES (
       $1,
       2,
       $2,
       $3,
       CASE WHEN $2 THEN now() ELSE NULL END,
       CASE WHEN $3 THEN now() ELSE NULL END
     )
     ON CONFLICT (contract_id) DO UPDATE SET
       transparency_rung = 2,
       rung2_coop_consented = CASE WHEN $2 THEN true ELSE commitment_rung_settings.rung2_coop_consented END,
       rung2_buyer_consented = CASE WHEN $3 THEN true ELSE commitment_rung_settings.rung2_buyer_consented END,
       rung2_coop_signed_at = CASE WHEN $2 THEN COALESCE(commitment_rung_settings.rung2_coop_signed_at, now()) ELSE commitment_rung_settings.rung2_coop_signed_at END,
       rung2_buyer_signed_at = CASE WHEN $3 THEN COALESCE(commitment_rung_settings.rung2_buyer_signed_at, now()) ELSE commitment_rung_settings.rung2_buyer_signed_at END,
       updated_at = now()
     RETURNING *`,
    [opts.contractId, isCoop, !isCoop],
  );
  const row = rows[0];
  if (!row) throw new Error(`recordRung2Consent for ${opts.contractId} returned no row`);
  return row;
}
