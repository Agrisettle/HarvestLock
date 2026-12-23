import { randomUUID } from "node:crypto";
import { pool } from "./pool.js";
import type { OverDeliveryOffer, OverDeliveryOfferStatus } from "../overDelivery.js";
import { effectiveOfferStatus, totalOfferAmount } from "../overDelivery.js";

interface OfferRow {
  id: string;
  contract_id: string;
  quantity: number;
  unit_price: string;
  total_amount: string;
  offered_at: Date;
  expires_at: Date;
  status: OverDeliveryOfferStatus;
}

function mapRow(row: OfferRow): OverDeliveryOffer {
  return {
    id: row.id,
    contract_id: row.contract_id,
    quantity: Number(row.quantity),
    unit_price: String(row.unit_price),
    total_amount: String(row.total_amount),
    offered_at: row.offered_at.toISOString(),
    expires_at: row.expires_at.toISOString(),
    status: row.status,
  };
}

export async function createOverDeliveryOffer(input: {
  contractId: string;
  quantity: number;
  unitPrice: string;
  expiresInSecs: number;
  nowMs?: number;
}): Promise<OverDeliveryOffer> {
  const nowMs = input.nowMs ?? Date.now();
  const id = randomUUID();
  const expiresAt = new Date(nowMs + input.expiresInSecs * 1000);
  const { rows } = await pool.query<OfferRow>(
    `INSERT INTO over_delivery_offers
       (id, contract_id, quantity, unit_price, total_amount, offered_at, expires_at, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending')
     RETURNING *`,
    [id, input.contractId, input.quantity, input.unitPrice, totalOfferAmount(input.quantity, input.unitPrice), new Date(nowMs), expiresAt],
  );
  return mapRow(rows[0]!);
}

/** The newest offer for a commitment, expired status resolved on read. */
export async function getOverDeliveryOffer(contractId: string, nowMs: number = Date.now()): Promise<OverDeliveryOffer | null> {
  const { rows } = await pool.query<OfferRow>(
    `SELECT * FROM over_delivery_offers
     WHERE contract_id = $1
     ORDER BY offered_at DESC
     LIMIT 1`,
    [contractId],
  );
  const row = rows[0];
  if (!row) return null;
  const offer = mapRow(row);
  const status = effectiveOfferStatus(offer, nowMs);
  if (status !== offer.status) {
    await updateOverDeliveryOfferStatus(contractId, offer.id, status);
    offer.status = status;
  }
  return offer;
}

export async function getOverDeliveryOfferById(
  contractId: string,
  offerId: string,
  nowMs: number = Date.now(),
): Promise<OverDeliveryOffer | null> {
  const { rows } = await pool.query<OfferRow>(
    "SELECT * FROM over_delivery_offers WHERE contract_id = $1 AND id = $2",
    [contractId, offerId],
  );
  const row = rows[0];
  if (!row) return null;
  const offer = mapRow(row);
  const status = effectiveOfferStatus(offer, nowMs);
  if (status !== offer.status) {
    await updateOverDeliveryOfferStatus(contractId, offer.id, status);
    offer.status = status;
  }
  return offer;
}

export async function updateOverDeliveryOfferStatus(
  contractId: string,
  offerId: string,
  status: OverDeliveryOfferStatus,
): Promise<OverDeliveryOffer | null> {
  const { rows } = await pool.query<OfferRow>(
    `UPDATE over_delivery_offers
     SET status = $3, updated_at = now()
     WHERE contract_id = $1 AND id = $2
     RETURNING *`,
    [contractId, offerId, status],
  );
  return rows[0] ? mapRow(rows[0]) : null;
}
