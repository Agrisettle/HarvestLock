import { pool } from "./pool.js";

export interface ReceivableListingRow {
  contract_id: string;
  cooperative_address: string;
  status: string;
  token_address: string;
  total_amount: string;
  enabled: boolean;
}

export interface ReceivableOfferRow {
  id: string;
  contract_id: string;
  lender_address: string;
  principal_amount: string;
  rate_bps: number;
  status: "open" | "awaiting_cooperative_signature" | "awaiting_lender_signature" | "funding_pending" | "funded" | "repaid" | "withdrawn";
  accepted_by: string | null;
  accepted_amount: string | null;
  repayment_cap: string | null;
  acceptance_operations: ReceivableOperationRow[] | null;
  acceptance_soroban_data_xdr: string | null;
  cooperative_auth_entry_xdr: string | null;
  signed_cooperative_auth_entry_xdr: string | null;
  unsigned_transaction_xdr: string | null;
  transaction_hash: string | null;
  acceptance_expires_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface ReceivableAuthEntryRow {
  address: string | null;
  entryXdr: string;
  signedEntryXdr?: string | null;
}

export interface ReceivableOperationRow {
  functionXdr: string;
  entries: ReceivableAuthEntryRow[];
}

export async function setReceivableListing(contractId: string, cooperativeAddress: string, enabled: boolean): Promise<void> {
  await pool.query(
    `INSERT INTO receivable_listings (contract_id, cooperative_address, enabled)
     VALUES ($1, $2, $3)
     ON CONFLICT (contract_id) DO UPDATE SET
       cooperative_address = EXCLUDED.cooperative_address,
       enabled = EXCLUDED.enabled,
       updated_at = now()`,
    [contractId, cooperativeAddress, enabled],
  );
}

export async function getReceivableListing(contractId: string): Promise<ReceivableListingRow | null> {
  const { rows } = await pool.query<ReceivableListingRow>(
    `SELECT l.contract_id, l.cooperative_address, c.status, c.token_address, c.total_amount, l.enabled
       FROM receivable_listings l
       JOIN commitments c ON c.contract_id = l.contract_id
      WHERE l.contract_id = $1`,
    [contractId],
  );
  return rows[0] ?? null;
}

export async function listReceivableListings(): Promise<ReceivableListingRow[]> {
  const { rows } = await pool.query<ReceivableListingRow>(
    `SELECT l.contract_id, l.cooperative_address, c.status, c.token_address, c.total_amount, l.enabled
       FROM receivable_listings l
       JOIN commitments c ON c.contract_id = l.contract_id
      WHERE l.enabled = TRUE AND c.status IN ('Locked', 'Delivered')
      ORDER BY l.updated_at DESC, l.contract_id
      LIMIT 50`,
  );
  return rows;
}

export async function expireStaleReceivableAcceptances(): Promise<void> {
  await pool.query(
    `UPDATE receivable_offers
        SET status = 'open',
            accepted_by = NULL,
            accepted_amount = NULL,
            repayment_cap = NULL,
            acceptance_operations = NULL,
            acceptance_soroban_data_xdr = NULL,
            cooperative_auth_entry_xdr = NULL,
            signed_cooperative_auth_entry_xdr = NULL,
            unsigned_transaction_xdr = NULL,
            acceptance_expires_at = NULL,
            updated_at = now()
      WHERE status IN ('awaiting_cooperative_signature', 'awaiting_lender_signature')
        AND acceptance_expires_at <= now()`,
  );
}

export async function createReceivableOffer(input: {
  contractId: string;
  lenderAddress: string;
  principalAmount: bigint;
  rateBps: number;
}): Promise<ReceivableOfferRow> {
  const { rows } = await pool.query<ReceivableOfferRow>(
    `INSERT INTO receivable_offers (contract_id, lender_address, principal_amount, rate_bps)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [input.contractId, input.lenderAddress, input.principalAmount.toString(), input.rateBps],
  );
  if (!rows[0]) throw new Error("insert of receivable offer returned no row");
  return rows[0];
}

export async function getReceivableOffer(id: string): Promise<ReceivableOfferRow | null> {
  const { rows } = await pool.query<ReceivableOfferRow>("SELECT * FROM receivable_offers WHERE id = $1", [id]);
  return rows[0] ?? null;
}

export async function listReceivableOffers(contractId?: string): Promise<ReceivableOfferRow[]> {
  const { rows } = contractId
    ? await pool.query<ReceivableOfferRow>(
        `SELECT * FROM receivable_offers
          WHERE contract_id = $1 AND status = 'open'
          ORDER BY rate_bps, created_at`,
        [contractId],
      )
    : await pool.query<ReceivableOfferRow>(
        `SELECT o.* FROM receivable_offers o
          JOIN receivable_listings l ON l.contract_id = o.contract_id
         WHERE l.enabled = TRUE AND o.status = 'open'
         ORDER BY o.created_at DESC`,
      );
  return rows;
}

export async function listLenderReceivableOffers(lenderAddress: string): Promise<ReceivableOfferRow[]> {
  const { rows } = await pool.query<ReceivableOfferRow>(
    "SELECT * FROM receivable_offers WHERE lender_address = $1 ORDER BY created_at DESC",
    [lenderAddress],
  );
  return rows;
}

export async function startReceivableAcceptance(input: {
  offerId: string;
  cooperativeAddress: string;
  acceptedAmount: bigint;
  repaymentCap: bigint;
  operations: ReceivableOperationRow[];
  sorobanDataXdr: string;
  cooperativeAuthEntryXdr: string;
  expiresAt: Date;
}): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE receivable_offers
        SET status = 'awaiting_cooperative_signature',
            accepted_by = $2,
            accepted_amount = $3,
            repayment_cap = $4,
            acceptance_operations = $5,
            acceptance_soroban_data_xdr = $6,
            cooperative_auth_entry_xdr = $7,
            acceptance_expires_at = $8,
            updated_at = now()
      WHERE id = $1 AND status = 'open'`,
    [
      input.offerId,
      input.cooperativeAddress,
      input.acceptedAmount.toString(),
      input.repaymentCap.toString(),
      JSON.stringify(input.operations),
      input.sorobanDataXdr,
      input.cooperativeAuthEntryXdr,
      input.expiresAt,
    ],
  );
  return rowCount === 1;
}

export async function completeReceivableAcceptance(input: {
  offerId: string;
  cooperativeAddress: string;
  signedAuthEntryXdr: string;
  unsignedTransactionXdr: string;
}): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE receivable_offers
        SET status = 'awaiting_lender_signature',
            signed_cooperative_auth_entry_xdr = $3,
            unsigned_transaction_xdr = $4,
            updated_at = now()
      WHERE id = $1 AND accepted_by = $2 AND status = 'awaiting_cooperative_signature'
        AND acceptance_expires_at > now()`,
    [input.offerId, input.cooperativeAddress, input.signedAuthEntryXdr, input.unsignedTransactionXdr],
  );
  return rowCount === 1;
}

export async function markReceivableFundingPending(offerId: string, transactionHash: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE receivable_offers
        SET status = 'funding_pending', transaction_hash = $2, updated_at = now()
      WHERE id = $1 AND status = 'awaiting_lender_signature'`,
    [offerId, transactionHash],
  );
  return rowCount === 1;
}

export async function markReceivableFunded(offerId: string): Promise<void> {
  await pool.query(
    `UPDATE receivable_offers
        SET status = 'funded', updated_at = now()
      WHERE id = $1 AND status = 'funding_pending'`,
    [offerId],
  );
}

export async function reopenReceivableOffer(offerId: string): Promise<void> {
  await pool.query(
    `UPDATE receivable_offers
        SET status = 'open',
            accepted_by = NULL,
            accepted_amount = NULL,
            repayment_cap = NULL,
            acceptance_operations = NULL,
            acceptance_soroban_data_xdr = NULL,
            cooperative_auth_entry_xdr = NULL,
            signed_cooperative_auth_entry_xdr = NULL,
            unsigned_transaction_xdr = NULL,
            transaction_hash = NULL,
            acceptance_expires_at = NULL,
            updated_at = now()
      WHERE id = $1 AND status IN ('awaiting_cooperative_signature', 'awaiting_lender_signature', 'funding_pending')`,
    [offerId],
  );
}

export async function withdrawOpenReceivableOffers(contractId: string): Promise<void> {
  await pool.query(
    `UPDATE receivable_offers SET status = 'withdrawn', updated_at = now()
      WHERE contract_id = $1 AND status = 'open'`,
    [contractId],
  );
}

export async function markReceivableOfferRepaid(offerId: string): Promise<void> {
  await pool.query(
    `UPDATE receivable_offers SET status = 'repaid', updated_at = now()
      WHERE id = $1 AND status = 'funded'`,
    [offerId],
  );
}
