import { createHash, randomBytes } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { pool } from "./pool.js";
import { getAllocationMembers } from "./allocationMembers.js";
import { BadRequestError, HttpError, NotFoundError } from "../errors.js";
import { normalizeNigerianPhone, type SmsProvider } from "../sms/provider.js";

export interface VoucherElection {
  id: string;
  contract_id: string;
  tranche: number;
  voucher_bps: number;
  category_splits: unknown;
  locked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SupplierRow {
  id: string;
  name: string;
  category: string;
  payout_address: string | null;
  active: boolean;
  status: "pending" | "approved" | "suspended" | "rejected";
  region_code: string | null;
  contact_name: string | null;
  contact_phone: string | null;
  stellar_address: string | null;
  review_notes: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  suspended_reason: string | null;
  suspended_at: string | null;
  created_at: string;
}

export interface SupplierDocumentRow {
  id: string;
  supplier_id: string;
  document_type: string;
  file_name: string;
  media_type: string;
  sha256: string;
  size_bytes: number;
  uploaded_at: string;
}

export interface VoucherReturnRow {
  id: string;
  voucher_id: string;
  batch_id: string;
  amount: string;
  reason: "expired" | "reversed";
  destination: "cooperative" | "member_cash";
  detail: string | null;
  actor: string | null;
  created_at: string;
}

export interface RedemptionRow {
  id: string;
  voucher_id: string;
  supplier_id: string;
  goods_description: string;
  status: "redeemed" | "paid" | "conflict";
  redeemed_at: string;
  tx_hash: string | null;
  paid_at: string | null;
  value?: string;
  code_hash?: string;
}

export function hashVoucherCode(code: string): string {
  return createHash("sha256").update(code.trim().toUpperCase()).digest("hex");
}

export async function upsertElection(
  contractId: string,
  tranche: number,
  voucherBps: number,
  categorySplits: unknown[],
): Promise<VoucherElection> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: existing } = await client.query<VoucherElection>(
      "SELECT * FROM voucher_elections WHERE contract_id = $1 AND tranche = $2 FOR UPDATE",
      [contractId, tranche],
    );
    if (existing[0]?.locked_at) {
      throw new Error("voucher election is locked after tranche release");
    }
    if (existing[0]) {
      await client.query(
        "INSERT INTO voucher_election_changes (election_id, voucher_bps, category_splits) VALUES ($1, $2, $3)",
        [existing[0].id, voucherBps, JSON.stringify(categorySplits)],
      );
    }
    const { rows } = await client.query<VoucherElection>(
      `INSERT INTO voucher_elections (contract_id, tranche, voucher_bps, category_splits)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (contract_id, tranche) DO UPDATE SET
         voucher_bps = EXCLUDED.voucher_bps,
         category_splits = EXCLUDED.category_splits,
         updated_at = now()
       RETURNING *`,
      [contractId, tranche, voucherBps, JSON.stringify(categorySplits)],
    );
    await client.query("COMMIT");
    if (!rows[0]) throw new Error("voucher election upsert returned no row");
    return rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function getElection(contractId: string, tranche: number): Promise<VoucherElection | null> {
  const { rows } = await pool.query<VoucherElection>(
    "SELECT * FROM voucher_elections WHERE contract_id = $1 AND tranche = $2",
    [contractId, tranche],
  );
  return rows[0] ?? null;
}

export async function lockElection(contractId: string, tranche: number): Promise<void> {
  await pool.query(
    "UPDATE voucher_elections SET locked_at = COALESCE(locked_at, now()), updated_at = now() WHERE contract_id = $1 AND tranche = $2",
    [contractId, tranche],
  );
}

export async function createSupplier(
  name: string,
  category: string,
  payoutAddress?: string,
  extra: { regionCode?: string; contactName?: string; contactPhone?: string } = {},
): Promise<SupplierRow> {
  const { rows } = await pool.query<SupplierRow>(
    `INSERT INTO voucher_suppliers
       (name, category, payout_address, stellar_address, status, active, region_code, contact_name, contact_phone)
     VALUES ($1, $2, $3, $3, 'pending', false, $4, $5, $6)
     RETURNING *`,
    [
      name,
      category,
      payoutAddress ?? null,
      extra.regionCode?.trim() || null,
      extra.contactName?.trim() || null,
      extra.contactPhone?.trim() || null,
    ],
  );
  if (!rows[0]) throw new Error("supplier insert returned no row");
  return rows[0];
}

export async function issueVouchers(opts: {
  contractId: string;
  tranche: number;
  releasedAmount: string;
  allocations: { memberHash?: string; value: string; category: string }[];
  expiresAt: string;
}): Promise<{ batchId: string; vouchers: { id: string; code: string }[] }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: batches } = await client.query<{ id: string }>(
      `INSERT INTO voucher_batches (contract_id, tranche, total_amount, released_amount)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (contract_id, tranche) DO UPDATE SET released_amount = EXCLUDED.released_amount
       RETURNING id`,
      [opts.contractId, opts.tranche, opts.releasedAmount, opts.releasedAmount],
    );
    const batchId = batches[0]?.id;
    if (!batchId) throw new Error("voucher batch insert returned no row");

    const { rows: existingVouchers } = await client.query<{ id: string }>(
      "SELECT id FROM vouchers WHERE batch_id = $1 LIMIT 1",
      [batchId],
    );
    if (existingVouchers[0]) {
      await client.query("COMMIT");
      await lockElection(opts.contractId, opts.tranche);
      return { batchId, vouchers: [] };
    }

    const issued = await client.query<{ value: string }>(
      "SELECT COALESCE(SUM(value), 0) AS value FROM vouchers WHERE batch_id = $1",
      [batchId],
    );
    let existing = BigInt(issued.rows[0]?.value ?? "0");
    const vouchers: { id: string; code: string }[] = [];
    for (const allocation of opts.allocations) {
      const value = BigInt(allocation.value);
      if (value <= 0n) throw new Error("voucher value must be positive");
      existing += value;
      if (existing > BigInt(opts.releasedAmount)) throw new Error("voucher value exceeds released tranche");

      const code = randomBytes(12).toString("hex").toUpperCase();
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO vouchers (batch_id, member_hash, code_hash, value, category, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [batchId, allocation.memberHash ?? null, hashVoucherCode(code), allocation.value, allocation.category, opts.expiresAt],
      );
      if (!rows[0]) throw new Error("voucher insert returned no row");
      vouchers.push({ id: rows[0].id, code });
    }
    await client.query("COMMIT");
    await lockElection(opts.contractId, opts.tranche);
    return { batchId, vouchers };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function redeemVoucher(opts: {
  code: string;
  supplierId: string;
  goodsDescription: string;
  deviceId?: string;
}): Promise<{ redemption: RedemptionRow; conflict: boolean; reason?: string }> {
  const codeHash = hashVoucherCode(opts.code);
  const client = await pool.connect();
  const conflict = (reason: string, voucher?: { id: string; value: string }): { redemption: RedemptionRow; conflict: boolean; reason: string } => ({
    redemption: {
      id: "",
      voucher_id: voucher?.id ?? "",
      supplier_id: opts.supplierId,
      goods_description: opts.goodsDescription,
      status: "conflict",
      redeemed_at: new Date().toISOString(),
      tx_hash: null,
      paid_at: null,
      value: voucher?.value,
    },
    conflict: true,
    reason,
  });
  try {
    await client.query("BEGIN");
    const { rows: suppliers } = await client.query<{
      active: boolean;
      status: string;
      region_code: string | null;
    }>(
      "SELECT active, status, region_code FROM voucher_suppliers WHERE id = $1 FOR UPDATE",
      [opts.supplierId],
    );
    const supplier = suppliers[0];
    if (!supplier) {
      await client.query("ROLLBACK");
      return conflict("supplier is unknown");
    }
    if (supplier.status !== "approved" || !supplier.active) {
      await client.query("ROLLBACK");
      return conflict(
        supplier.status === "suspended"
          ? "supplier is suspended"
          : `supplier is not approved (status: ${supplier.status})`,
      );
    }
    const { rows: vouchers } = await client.query<{
      id: string;
      expires_at: string;
      status: string;
      value: string;
      contract_id: string;
    }>(
      `SELECT v.id, v.expires_at, v.status, v.value, b.contract_id
       FROM vouchers v JOIN voucher_batches b ON b.id = v.batch_id
       WHERE v.code_hash = $1 FOR UPDATE OF v`,
      [codeHash],
    );
    if (!vouchers[0]) {
      await client.query("ROLLBACK");
      return conflict("voucher is unknown");
    }
    const voucher = vouchers[0];
    if (voucher.status !== "issued" || new Date(voucher.expires_at).getTime() <= Date.now()) {
      await client.query("ROLLBACK");
      return conflict("voucher has already been redeemed, is expired, or is void", voucher);
    }

    // #531: a cooperative may restrict its members to approved suppliers in
    // its region and/or an explicit allow-list. The voucher's commitment
    // identifies the cooperative.
    const { rows: commitments } = await client.query<{ cooperative_address: string }>(
      "SELECT cooperative_address FROM commitments WHERE contract_id = $1",
      [voucher.contract_id],
    );
    const cooperative = commitments[0]?.cooperative_address;
    if (cooperative) {
      const { rows: policies } = await client.query<{ restrict_to_region: boolean; region_code: string | null }>(
        "SELECT restrict_to_region, region_code FROM cooperative_supplier_policies WHERE cooperative_address = $1",
        [cooperative],
      );
      const policy = policies[0];
      const { rows: allowed } = await client.query<{ supplier_id: string }>(
        "SELECT supplier_id FROM cooperative_allowed_suppliers WHERE cooperative_address = $1",
        [cooperative],
      );
      if (policy?.restrict_to_region) {
        if (!supplier.region_code) {
          await client.query("ROLLBACK");
          return conflict("supplier has no region and is not allowed for this cooperative");
        }
        if (policy.region_code && supplier.region_code !== policy.region_code) {
          await client.query("ROLLBACK");
          return conflict(
            `supplier region ${supplier.region_code} is not allowed for cooperative region ${policy.region_code}`,
          );
        }
      }
      if (allowed.length > 0 && !allowed.some((row) => row.supplier_id === opts.supplierId)) {
        await client.query("ROLLBACK");
        return conflict("supplier is not on this cooperative's allow-list");
      }
    }

    await client.query("UPDATE vouchers SET status = 'redeemed' WHERE id = $1", [voucher.id]);
    const { rows } = await client.query<RedemptionRow>(
      `INSERT INTO voucher_redemptions (voucher_id, supplier_id, goods_description)
       VALUES ($1, $2, $3)
       ON CONFLICT (voucher_id) DO UPDATE SET status = voucher_redemptions.status
       RETURNING *`,
      [voucher.id, opts.supplierId, opts.goodsDescription],
    );
    await client.query("COMMIT");
    if (!rows[0]) throw new Error("redemption insert returned no row");
    return { redemption: rows[0], conflict: false };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function listSupplierRedemptions(supplierId: string): Promise<RedemptionRow[]> {
  const { rows } = await pool.query<RedemptionRow>(
    `SELECT r.*, v.value, v.code_hash
     FROM voucher_redemptions r
     JOIN vouchers v ON v.id = r.voucher_id
     WHERE r.supplier_id = $1
     ORDER BY r.redeemed_at DESC`,
    [supplierId],
  );
  return rows;
}

export async function createSupplierPayment(supplierId: string, redemptionIds: string[]): Promise<{ id: string; amount: string }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: selected } = await client.query<{ id: string; value: string }>(
      `SELECT r.id, v.value
       FROM voucher_redemptions r
       JOIN vouchers v ON v.id = r.voucher_id
       WHERE r.supplier_id = $1 AND r.status = 'redeemed' AND r.id = ANY($2::uuid[])
       FOR UPDATE OF r`,
      [supplierId, redemptionIds],
    );
    if (selected.length !== redemptionIds.length) throw new Error("all redemptions must belong to supplier and be unpaid");
    const amount = selected.reduce((sum, row) => sum + BigInt(row.value), 0n);
    const sortedIds = [...redemptionIds].sort();
    const { rows: existingPayments } = await client.query<{ id: string; amount: string; redemption_ids: string[] }>(
      "SELECT id, amount, redemption_ids FROM supplier_payments WHERE supplier_id = $1 AND status = 'pending'",
      [supplierId],
    );
    const existing = existingPayments.find((row) =>
      JSON.stringify([...row.redemption_ids].sort()) === JSON.stringify(sortedIds),
    );
    if (existing) {
      await client.query("COMMIT");
      return { id: existing.id, amount: existing.amount };
    }
    const { rows } = await client.query<{ id: string }>(
      "INSERT INTO supplier_payments (supplier_id, amount, redemption_ids) VALUES ($1, $2, $3) RETURNING id",
      [supplierId, amount.toString(), JSON.stringify(sortedIds)],
    );
    await client.query("COMMIT");
    return { id: rows[0]?.id ?? "", amount: amount.toString() };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function confirmSupplierPayment(paymentId: string, txHash: string, redemptionIds: string[]): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: payment } = await client.query<{ status: string; amount: string; supplier_id: string; redemption_ids: string[] }>(
      "SELECT status, amount, supplier_id, redemption_ids FROM supplier_payments WHERE id = $1 FOR UPDATE",
      [paymentId],
    );
    if (!payment[0]) throw new Error("supplier payment not found");
    if (payment[0].status === "paid") {
      await client.query("COMMIT");
      return;
    }
    const storedIds = [...(payment[0].redemption_ids ?? [])].sort();
    const requestedIds = [...redemptionIds].sort();
    if (JSON.stringify(storedIds) !== JSON.stringify(requestedIds)) {
      throw new Error("payment redemption set mismatch");
    }
    const { rows: selected } = await client.query<{ value: string }>(
      `SELECT v.value
       FROM voucher_redemptions r
       JOIN vouchers v ON v.id = r.voucher_id
       WHERE r.id = ANY($1::uuid[]) AND r.supplier_id = $2`,
      [redemptionIds, payment[0].supplier_id],
    );
    const total = selected.reduce((sum, row) => sum + BigInt(row.value), 0n);
    if (total.toString() !== payment[0].amount) {
      throw new Error("payment amount does not equal redeemed value");
    }
    await client.query(
      "UPDATE supplier_payments SET status = 'paid', tx_hash = $2, paid_at = now() WHERE id = $1",
      [paymentId, txHash],
    );
    await client.query(
      `UPDATE voucher_redemptions
       SET status = 'paid', tx_hash = $2, paid_at = now()
       WHERE id = ANY($1::uuid[])`,
      [redemptionIds, txHash],
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Issuance hook for a tranche observed as released from the live chain.
 * Idempotent at voucher-batch and election level: repeated cache refreshes
 * cannot create a second batch or duplicate member vouchers.
 */
export async function issueReleasedTranche(opts: {
  contractId: string;
  tranche: 1 | 2;
  releasedAmount: string;
  expiresAt: string;
}): Promise<{ batchId: string; vouchers: { id: string; code: string }[] }> {
  const election = await getElection(opts.contractId, opts.tranche);
  if (!election) return { batchId: "", vouchers: [] };
  if (election.locked_at) {
    const { rows } = await pool.query<{ id: string }>(
      "SELECT id FROM voucher_batches WHERE contract_id = $1 AND tranche = $2",
      [opts.contractId, opts.tranche],
    );
    return { batchId: rows[0]?.id ?? "", vouchers: [] };
  }

  const voucherAmount = (BigInt(opts.releasedAmount) * BigInt(election.voucher_bps)) / 10000n;
  if (voucherAmount <= 0n) {
    await lockElection(opts.contractId, opts.tranche);
    return { batchId: "", vouchers: [] };
  }

  const members = await getAllocationMembers(opts.contractId);
  const categorySplits = election.category_splits as { category?: string; bps?: number }[];
  const allocations: { memberHash?: string; value: string; category: string }[] = [];

  if (members.length > 0) {
    for (const member of members) {
      const memberVoucherAmount = (voucherAmount * BigInt(member.share_bps)) / 10000n;
      if (memberVoucherAmount <= 0n) continue;
      let remainder = memberVoucherAmount;
      for (let i = 0; i < categorySplits.length; i++) {
        const split = categorySplits[i];
        if (!split?.category) continue;
        const categoryAmount = i === categorySplits.length - 1
          ? remainder
          : (memberVoucherAmount * BigInt(split.bps ?? 0)) / 10000n;
        if (categoryAmount <= 0n) continue;
        allocations.push({
          memberHash: member.member_hash,
          value: categoryAmount.toString(),
          category: split.category,
        });
        remainder -= categoryAmount;
      }
    }
  } else {
    let remainder = voucherAmount;
    for (let i = 0; i < categorySplits.length; i++) {
      const split = categorySplits[i];
      if (!split?.category) continue;
      const categoryAmount = i === categorySplits.length - 1
        ? remainder
        : (voucherAmount * BigInt(split.bps ?? 0)) / 10000n;
      if (categoryAmount <= 0n) continue;
      allocations.push({ value: categoryAmount.toString(), category: split.category });
      remainder -= categoryAmount;
    }
  }

  return issueVouchers({
    contractId: opts.contractId,
    tranche: opts.tranche,
    releasedAmount: opts.releasedAmount,
    allocations,
    expiresAt: opts.expiresAt,
  });
}

// ---------------------------------------------------------------------------
// Supplier onboarding, documents, approval, suspension and cooperative
// restrictions (#531).
// ---------------------------------------------------------------------------

export async function getSupplier(supplierId: string): Promise<SupplierRow | null> {
  const { rows } = await pool.query<SupplierRow>("SELECT * FROM voucher_suppliers WHERE id = $1", [supplierId]);
  return rows[0] ?? null;
}

export async function listSuppliers(filters: { status?: string; regionCode?: string } = {}): Promise<SupplierRow[]> {
  const conditions: string[] = [];
  const values: unknown[] = [];
  if (filters.status) {
    values.push(filters.status);
    conditions.push(`status = $${values.length}`);
  }
  if (filters.regionCode) {
    values.push(filters.regionCode);
    conditions.push(`region_code = $${values.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await pool.query<SupplierRow>(
    `SELECT * FROM voucher_suppliers ${where} ORDER BY created_at DESC`,
    values,
  );
  return rows;
}

export async function addSupplierDocuments(
  supplierId: string,
  documents: Array<{
    documentType: string;
    fileName: string;
    mediaType: string;
    sha256: string;
    sizeBytes: number;
  }>,
): Promise<SupplierDocumentRow[]> {
  if (documents.length === 0) return [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: existing } = await client.query<{ id: string }>(
      "SELECT id FROM voucher_suppliers WHERE id = $1 FOR UPDATE",
      [supplierId],
    );
    if (!existing[0]) {
      await client.query("ROLLBACK");
      throw new NotFoundError(`supplier ${supplierId} was not found`);
    }
    const inserted: SupplierDocumentRow[] = [];
    for (const doc of documents) {
      const { rows } = await client.query<SupplierDocumentRow>(
        `INSERT INTO supplier_documents
           (supplier_id, document_type, file_name, media_type, sha256, size_bytes)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (supplier_id, sha256, file_name) DO UPDATE
           SET document_type = EXCLUDED.document_type,
               media_type = EXCLUDED.media_type,
               size_bytes = EXCLUDED.size_bytes
         RETURNING *`,
        [supplierId, doc.documentType, doc.fileName, doc.mediaType, doc.sha256, doc.sizeBytes],
      );
      if (rows[0]) inserted.push(rows[0]);
    }
    await client.query("COMMIT");
    return inserted;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function getSupplierDocuments(supplierId: string): Promise<SupplierDocumentRow[]> {
  const { rows } = await pool.query<SupplierDocumentRow>(
    "SELECT * FROM supplier_documents WHERE supplier_id = $1 ORDER BY uploaded_at ASC",
    [supplierId],
  );
  return rows;
}

export async function approveSupplier(
  supplierId: string,
  actor: string,
  notes?: string,
): Promise<SupplierRow> {
  const existing = await getSupplier(supplierId);
  if (!existing) throw new NotFoundError(`supplier ${supplierId} was not found`);
  const address = existing.stellar_address ?? existing.payout_address;
  if (!address || !StrKey.isValidEd25519PublicKey(address)) {
    throw new BadRequestError("supplier has no valid Stellar address to approve");
  }
  const { rows } = await pool.query<SupplierRow>(
    `UPDATE voucher_suppliers
     SET status = 'approved',
         active = true,
         stellar_address = $2,
         payout_address = COALESCE(payout_address, $2),
         review_notes = COALESCE($3, review_notes),
         reviewed_by = $4,
         reviewed_at = now(),
         suspended_reason = NULL,
         suspended_at = NULL
     WHERE id = $1 AND status IN ('pending', 'suspended', 'rejected', 'approved')
     RETURNING *`,
    [supplierId, address, notes ?? null, actor],
  );
  if (!rows[0]) throw new HttpError(409, `supplier ${supplierId} cannot be approved from its current state`);
  return rows[0];
}

export async function rejectSupplier(supplierId: string, actor: string, reason: string): Promise<SupplierRow> {
  if (!reason.trim()) throw new BadRequestError("reason is required");
  const { rows } = await pool.query<SupplierRow>(
    `UPDATE voucher_suppliers
     SET status = 'rejected', active = false, review_notes = $2, reviewed_by = $3, reviewed_at = now()
     WHERE id = $1 AND status IN ('pending', 'suspended')
     RETURNING *`,
    [supplierId, reason.trim(), actor],
  );
  if (!rows[0]) throw new NotFoundError(`pending or suspended supplier ${supplierId} was not found`);
  return rows[0];
}

export async function suspendSupplier(supplierId: string, actor: string, reason: string): Promise<SupplierRow> {
  if (!reason.trim()) throw new BadRequestError("reason is required");
  const { rows } = await pool.query<SupplierRow>(
    `UPDATE voucher_suppliers
     SET status = 'suspended', active = false, suspended_reason = $2,
         suspended_at = now(), reviewed_by = $3
     WHERE id = $1 AND status = 'approved'
     RETURNING *`,
    [supplierId, reason.trim(), actor],
  );
  if (!rows[0]) throw new NotFoundError(`approved supplier ${supplierId} was not found`);
  return rows[0];
}

export interface CooperativeSupplierPolicy {
  cooperative_address: string;
  restrict_to_region: boolean;
  region_code: string | null;
  allowed_supplier_ids: string[];
  updated_at: string;
}

export async function getCooperativeSupplierPolicy(cooperative: string): Promise<CooperativeSupplierPolicy | null> {
  const { rows } = await pool.query<{ cooperative_address: string; restrict_to_region: boolean; region_code: string | null; updated_at: Date }>(
    "SELECT cooperative_address, restrict_to_region, region_code, updated_at FROM cooperative_supplier_policies WHERE cooperative_address = $1",
    [cooperative],
  );
  if (!rows[0]) return null;
  const { rows: allowed } = await pool.query<{ supplier_id: string }>(
    "SELECT supplier_id FROM cooperative_allowed_suppliers WHERE cooperative_address = $1 ORDER BY supplier_id",
    [cooperative],
  );
  return {
    cooperative_address: rows[0].cooperative_address,
    restrict_to_region: rows[0].restrict_to_region,
    region_code: rows[0].region_code,
    allowed_supplier_ids: allowed.map((r) => r.supplier_id),
    updated_at: new Date(rows[0].updated_at).toISOString(),
  };
}

export async function setCooperativeSupplierPolicy(
  cooperative: string,
  input: { restrictToRegion: boolean; regionCode?: string | null; allowedSupplierIds?: string[] },
): Promise<CooperativeSupplierPolicy> {
  if (!StrKey.isValidEd25519PublicKey(cooperative)) {
    throw new BadRequestError("cooperativeAddress must be a valid Stellar public key");
  }
  const region = input.regionCode?.trim() || null;
  const ids = [...new Set(input.allowedSupplierIds ?? [])];
  for (const id of ids) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new BadRequestError(`allowedSupplierIds contains an invalid UUID: ${id}`);
    }
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO cooperative_supplier_policies (cooperative_address, restrict_to_region, region_code)
       VALUES ($1, $2, $3)
       ON CONFLICT (cooperative_address) DO UPDATE SET
         restrict_to_region = EXCLUDED.restrict_to_region,
         region_code = EXCLUDED.region_code,
         updated_at = now()`,
      [cooperative, input.restrictToRegion, region],
    );
    if (input.allowedSupplierIds !== undefined) {
      await client.query("DELETE FROM cooperative_allowed_suppliers WHERE cooperative_address = $1", [cooperative]);
      for (const supplierId of ids) {
        const { rows: supplier } = await client.query("SELECT id FROM voucher_suppliers WHERE id = $1", [supplierId]);
        if (!supplier[0]) throw new BadRequestError(`supplier ${supplierId} was not found`);
        await client.query(
          "INSERT INTO cooperative_allowed_suppliers (cooperative_address, supplier_id) VALUES ($1, $2)",
          [cooperative, supplierId],
        );
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  const policy = await getCooperativeSupplierPolicy(cooperative);
  if (!policy) throw new Error("cooperative supplier policy upsert returned no row");
  return policy;
}

// ---------------------------------------------------------------------------
// #529: expiry reminders, expiry crediting and manual reversal.
// ---------------------------------------------------------------------------

export interface VoucherExpiryResult {
  expiredCount: number;
  expiredValue: string;
  returns: VoucherReturnRow[];
}

async function returnVoucherValue(
  client: import("pg").PoolClient,
  voucher: { id: string; batch_id: string; value: string },
  reason: "expired" | "reversed",
  opts: { destination?: "cooperative" | "member_cash"; detail?: string | null; actor?: string | null; occurredAt: Date },
): Promise<VoucherReturnRow> {
  const { rows } = await client.query<VoucherReturnRow & { created_at: Date }>(
    `INSERT INTO voucher_returns (voucher_id, batch_id, amount, reason, destination, detail, actor, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      voucher.id,
      voucher.batch_id,
      voucher.value,
      reason,
      opts.destination ?? "cooperative",
      opts.detail ?? null,
      opts.actor ?? null,
      opts.occurredAt,
    ],
  );
  await client.query(
    "UPDATE voucher_batches SET returned_amount = returned_amount + $2 WHERE id = $1",
    [voucher.batch_id, voucher.value],
  );
  if (!rows[0]) throw new Error("voucher return insert returned no row");
  return { ...rows[0], created_at: new Date(rows[0].created_at).toISOString() };
}

/**
 * Marks every issued voucher whose expires_at <= now as expired and credits
 * its value back to the cooperative (recorded in voucher_returns and on the
 * batch's returned_amount). Safe to run repeatedly: the row lock plus the
 * status guard means a voucher can never be credited twice.
 */
export async function expireVouchers(opts: { now?: Date; destination?: "cooperative" | "member_cash" } = {}): Promise<VoucherExpiryResult> {
  const now = opts.now ?? new Date();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: due } = await client.query<{ id: string; batch_id: string; value: string }>(
      `SELECT id, batch_id, value FROM vouchers
       WHERE status = 'issued' AND expires_at <= $1
       FOR UPDATE SKIP LOCKED`,
      [now],
    );
    const returns: VoucherReturnRow[] = [];
    let expiredValue = 0n;
    for (const voucher of due) {
      const updated = await client.query(
        "UPDATE vouchers SET status = 'expired', expired_at = $2 WHERE id = $1 AND status = 'issued'",
        [voucher.id, now],
      );
      if ((updated.rowCount ?? 0) === 0) continue;
      returns.push(
        await returnVoucherValue(client, voucher, "expired", {
          destination: opts.destination ?? "cooperative",
          detail: "voucher reached its expiry time",
          occurredAt: now,
        }),
      );
      expiredValue += BigInt(voucher.value);
    }
    await client.query("COMMIT");
    return { expiredCount: returns.length, expiredValue: expiredValue.toString(), returns };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export interface VoucherReminderResult {
  reminded: number;
  skipped: number;
  failed: number;
}

/**
 * Sends one SMS reminder per issued voucher inside the N-day window before
 * expiry (now < expires_at <= now + N days). A voucher already reminded or
 * already expired is skipped. Reminder marks are written only after the
 * gateway accepts the message.
 */
export async function sendVoucherExpiryReminders(opts: {
  provider: SmsProvider;
  now?: Date;
  reminderDays?: number;
  locale?: string;
  log?: (message: string) => void;
}): Promise<VoucherReminderResult> {
  const now = opts.now ?? new Date();
  const days = opts.reminderDays ?? Number(process.env.VOUCHER_REMINDER_DAYS ?? 7);
  const log = opts.log ?? (() => {});
  const { rows } = await pool.query<{
    id: string;
    value: string;
    category: string;
    expires_at: Date;
    phone_number: string | null;
  }>(
    `SELECT v.id, v.value, v.category, v.expires_at, am.phone_number
     FROM vouchers v
     JOIN allocation_members am ON am.member_hash = v.member_hash
     WHERE v.status = 'issued'
       AND v.reminder_sent_at IS NULL
       AND v.expires_at > $1
       AND v.expires_at <= $1 + ($2::int * interval '1 day')
       AND am.phone_number IS NOT NULL
     ORDER BY v.expires_at ASC, v.id ASC`,
    [now, days],
  );
  let reminded = 0;
  let skipped = 0;
  let failed = 0;
  for (const row of rows) {
    const to = row.phone_number ? normalizeNigerianPhone(row.phone_number) : null;
    if (!to) {
      skipped++;
      continue;
    }
    const expiry = new Date(row.expires_at).toISOString().slice(0, 10);
    const body = `HarvestLock: Your ${row.category} voucher worth ${row.value} expires on ${expiry}. Redeem it at an approved supplier before it expires.`;
    try {
      await opts.provider.send(to, body);
      await pool.query("UPDATE vouchers SET reminder_sent_at = $2 WHERE id = $1 AND reminder_sent_at IS NULL", [
        row.id,
        now,
      ]);
      reminded++;
    } catch (err) {
      failed++;
      log(`voucher expiry reminder failed for voucher ${row.id}: ${(err as Error).message}`);
    }
  }
  return { reminded, skipped, failed };
}

export async function reverseVoucher(opts: {
  voucherId?: string;
  code?: string;
  reason: string;
  actor?: string;
}): Promise<{ voucher: Record<string, unknown>; returned: VoucherReturnRow }> {
  const reason = opts.reason.trim();
  if (!reason) throw new BadRequestError("reason is required for reversal");
  if (!opts.voucherId && !opts.code) throw new BadRequestError("voucherId or code is required");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = opts.voucherId
      ? await client.query<{ id: string; batch_id: string; value: string; status: string; expires_at: Date; category: string; member_hash: string | null }>(
          "SELECT id, batch_id, value, status, expires_at, category, member_hash FROM vouchers WHERE id = $1 FOR UPDATE",
          [opts.voucherId],
        )
      : await client.query<{ id: string; batch_id: string; value: string; status: string; expires_at: Date; category: string; member_hash: string | null }>(
          "SELECT id, batch_id, value, status, expires_at, category, member_hash FROM vouchers WHERE code_hash = $1 FOR UPDATE",
          [hashVoucherCode(opts.code!)],
        );
    const voucher = rows[0];
    if (!voucher) {
      await client.query("ROLLBACK");
      throw new NotFoundError("voucher was not found");
    }
    if (voucher.status !== "issued") {
      await client.query("ROLLBACK");
      throw new HttpError(409, `voucher is ${voucher.status}; only an issued voucher can be reversed`);
    }
    const occurredAt = new Date();
    await client.query(
      `UPDATE vouchers
       SET status = 'void', reversed_at = $2, reversal_reason = $3, reversed_by = $4
       WHERE id = $1 AND status = 'issued'`,
      [voucher.id, occurredAt, reason, opts.actor ?? null],
    );
    const returned = await returnVoucherValue(client, voucher, "reversed", {
      destination: "cooperative",
      detail: reason,
      actor: opts.actor ?? null,
      occurredAt,
    });
    await client.query("COMMIT");
    return {
      voucher: {
        id: voucher.id,
        batch_id: voucher.batch_id,
        value: voucher.value,
        category: voucher.category,
        status: "void",
        expires_at: new Date(voucher.expires_at).toISOString(),
        reversed_at: occurredAt.toISOString(),
        reversal_reason: reason,
        reversed_by: opts.actor ?? null,
      },
      returned,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Nightly voucher lifecycle run: reminder first, then expiry and credit-back. */
export async function runVoucherLifecycle(opts: {
  provider: SmsProvider;
  now?: Date;
  reminderDays?: number;
  log?: (message: string) => void;
}): Promise<{ reminders: VoucherReminderResult; expiry: VoucherExpiryResult }> {
  const reminders = await sendVoucherExpiryReminders(opts);
  const expiry = await expireVouchers({ now: opts.now });
  return { reminders, expiry };
}
