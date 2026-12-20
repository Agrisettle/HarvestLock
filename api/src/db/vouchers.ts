import { createHash, randomBytes } from "node:crypto";
import { pool } from "./pool.js";
import { getAllocationMembers } from "./allocationMembers.js";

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

export async function createSupplier(name: string, category: string, payoutAddress?: string): Promise<SupplierRow> {
  const { rows } = await pool.query<SupplierRow>(
    `INSERT INTO voucher_suppliers (name, category, payout_address)
     VALUES ($1, $2, $3) RETURNING *`,
    [name, category, payoutAddress ?? null],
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
}): Promise<{ redemption: RedemptionRow; conflict: boolean }> {
  const codeHash = hashVoucherCode(opts.code);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: suppliers } = await client.query<{ active: boolean }>(
      "SELECT active FROM voucher_suppliers WHERE id = $1 FOR UPDATE",
      [opts.supplierId],
    );
    if (!suppliers[0]?.active) {
      await client.query("ROLLBACK");
      return { redemption: { id: "", voucher_id: "", supplier_id: opts.supplierId, goods_description: opts.goodsDescription, status: "conflict", redeemed_at: new Date().toISOString(), tx_hash: null, paid_at: null }, conflict: true };
    }
    const { rows: vouchers } = await client.query<{ id: string; expires_at: string; status: string; value: string }>(
      "SELECT id, expires_at, status, value FROM vouchers WHERE code_hash = $1 FOR UPDATE",
      [codeHash],
    );
    if (!vouchers[0]) {
      await client.query("ROLLBACK");
      return { redemption: { id: "", voucher_id: "", supplier_id: opts.supplierId, goods_description: opts.goodsDescription, status: "conflict", redeemed_at: new Date().toISOString(), tx_hash: null, paid_at: null }, conflict: true };
    }
    const voucher = vouchers[0];
    if (voucher.status !== "issued" || new Date(voucher.expires_at).getTime() <= Date.now()) {
      await client.query("ROLLBACK");
      return { redemption: { id: "", voucher_id: voucher.id, supplier_id: opts.supplierId, goods_description: opts.goodsDescription, status: "conflict", redeemed_at: new Date().toISOString(), tx_hash: null, paid_at: null, value: voucher.value }, conflict: true };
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
