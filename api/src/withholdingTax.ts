import { StrKey } from "@stellar/stellar-sdk";
import { pool } from "./db/pool.js";
import { BadRequestError } from "./errors.js";

export interface RecordWithholdingInput {
  contractId: string;
  buyerAddress: string;
  cooperativeAddress: string;
  memberAddress?: string | null;
  paymentStage: string;
  grossAmount: string | number | bigint;
  withholdingBps: number;
  remittanceReference: string;
  paidAt?: string;
}

export interface WithholdingEntry {
  id: string;
  contract_id: string;
  buyer_address: string;
  cooperative_address: string;
  member_address: string | null;
  payment_stage: string;
  gross_amount: string;
  withholding_bps: number;
  withholding_amount: string;
  net_amount: string;
  remittance_reference: string;
  paid_at: string;
}

export interface WithholdingReport {
  buyerAddress: string;
  period: { from: string | null; to: string | null };
  summary: {
    count: number;
    totalGross: string;
    totalWithholding: string;
    totalNet: string;
  };
  entries: WithholdingEntry[];
}

function parseNonNegativeBigInt(value: unknown, field: string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) throw new BadRequestError(`${field} must be non-negative`);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0) throw new BadRequestError(`${field} must be a non-negative integer`);
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw new BadRequestError(`${field} must be a non-negative integer`);
}

function requireAddress(value: unknown, field: string): string {
  if (typeof value !== "string" || !StrKey.isValidEd25519PublicKey(value)) {
    throw new BadRequestError(`${field} must be a valid Stellar public key`);
  }
  return value;
}

export function computeWithholdingSplit(grossAmount: bigint, withholdingBps: number): {
  withholdingAmount: bigint;
  netAmount: bigint;
} {
  if (!Number.isInteger(withholdingBps) || withholdingBps < 0 || withholdingBps > 10000) {
    throw new BadRequestError("withholdingBps must be an integer between 0 and 10000");
  }
  const withholdingAmount = (grossAmount * BigInt(withholdingBps)) / 10000n;
  const netAmount = grossAmount - withholdingAmount;
  return { withholdingAmount, netAmount };
}

export async function recordWithholdingPayment(input: RecordWithholdingInput): Promise<WithholdingEntry> {
  if (!input.contractId || typeof input.contractId !== "string") {
    throw new BadRequestError("contractId is required");
  }
  const buyerAddress = requireAddress(input.buyerAddress, "buyerAddress");
  const cooperativeAddress = requireAddress(input.cooperativeAddress, "cooperativeAddress");
  const memberAddress = input.memberAddress ? requireAddress(input.memberAddress, "memberAddress") : null;
  if (!input.paymentStage || typeof input.paymentStage !== "string") {
    throw new BadRequestError("paymentStage is required");
  }
  if (!input.remittanceReference || typeof input.remittanceReference !== "string") {
    throw new BadRequestError("remittanceReference is required");
  }

  const gross = parseNonNegativeBigInt(input.grossAmount, "grossAmount");
  const { withholdingAmount, netAmount } = computeWithholdingSplit(gross, input.withholdingBps);

  const { rows } = await pool.query<WithholdingEntry & { paid_at: Date }>(
    `INSERT INTO withholding_remittances (
       contract_id, buyer_address, cooperative_address, member_address,
       payment_stage, gross_amount, withholding_bps, withholding_amount,
       net_amount, remittance_reference, paid_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::timestamptz, now()))
     RETURNING id, contract_id, buyer_address, cooperative_address, member_address,
               payment_stage, gross_amount::text, withholding_bps,
               withholding_amount::text, net_amount::text, remittance_reference, paid_at`,
    [
      input.contractId,
      buyerAddress,
      cooperativeAddress,
      memberAddress,
      input.paymentStage,
      gross.toString(),
      input.withholdingBps,
      withholdingAmount.toString(),
      netAmount.toString(),
      input.remittanceReference,
      input.paidAt ?? null,
    ],
  );

  const r = rows[0]!;
  return { ...r, paid_at: new Date(r.paid_at).toISOString() };
}

export async function generateWithholdingReport(params: {
  buyerAddress: string;
  from?: string | null;
  to?: string | null;
}): Promise<WithholdingReport> {
  const buyerAddress = requireAddress(params.buyerAddress, "buyerAddress");
  const from = params.from ?? null;
  const to = params.to ?? null;

  const { rows } = await pool.query<WithholdingEntry & { paid_at: Date }>(
    `SELECT id, contract_id, buyer_address, cooperative_address, member_address,
            payment_stage, gross_amount::text, withholding_bps,
            withholding_amount::text, net_amount::text, remittance_reference, paid_at
     FROM withholding_remittances
     WHERE buyer_address = $1
       AND ($2::timestamptz IS NULL OR paid_at >= $2::timestamptz)
       AND ($3::timestamptz IS NULL OR paid_at <= $3::timestamptz)
     ORDER BY paid_at ASC, id ASC`,
    [buyerAddress, from, to],
  );

  let totalGross = 0n;
  let totalWithholding = 0n;
  let totalNet = 0n;

  const entries: WithholdingEntry[] = rows.map((r) => {
    totalGross += BigInt(r.gross_amount);
    totalWithholding += BigInt(r.withholding_amount);
    totalNet += BigInt(r.net_amount);
    return { ...r, paid_at: new Date(r.paid_at).toISOString() };
  });

  return {
    buyerAddress,
    period: { from, to },
    summary: {
      count: entries.length,
      totalGross: totalGross.toString(),
      totalWithholding: totalWithholding.toString(),
      totalNet: totalNet.toString(),
    },
    entries,
  };
}

function csvEscape(value: string | number | null): string {
  const s = value === null ? "" : String(value);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function formatWithholdingReportCsv(report: WithholdingReport): string {
  const header = [
    "contract_id",
    "buyer_address",
    "cooperative_address",
    "member_address",
    "payment_stage",
    "gross_amount",
    "withholding_bps",
    "withholding_amount",
    "net_amount",
    "remittance_reference",
    "paid_at",
  ].join(",");

  const lines = report.entries.map((e) =>
    [
      e.contract_id,
      e.buyer_address,
      e.cooperative_address,
      e.member_address,
      e.payment_stage,
      e.gross_amount,
      e.withholding_bps,
      e.withholding_amount,
      e.net_amount,
      e.remittance_reference,
      e.paid_at,
    ]
      .map(csvEscape)
      .join(","),
  );

  lines.push(
    [
      "TOTAL",
      report.buyerAddress,
      "",
      "",
      "",
      report.summary.totalGross,
      "",
      report.summary.totalWithholding,
      report.summary.totalNet,
      "",
      "",
    ]
      .map(csvEscape)
      .join(","),
  );

  return [header, ...lines].join("\n");
}
