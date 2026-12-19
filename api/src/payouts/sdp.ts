import { randomUUID } from "node:crypto";
import { Networks } from "@stellar/stellar-sdk";
import { pool } from "../db/pool.js";
import { ConfigurationError } from "../errors.js";

export type ProviderStatus = "pending" | "paid" | "failed" | "unclaimed" | "cancelled";

export interface ProviderPayment {
  externalId: string;
  status: ProviderStatus;
  amount: string;
}

export interface PayoutAdapter {
  /** Must be safe to repeat: the same key never pays twice. */
  send(p: { key: string; contractId: string; phone: string; amount: string }): Promise<{ externalId: string }>;
  get(externalId: string): Promise<ProviderPayment | null>;
  list(contractId: string): Promise<ProviderPayment[]>;
  /** False when the money has already moved. */
  cancel(externalId: string): Promise<boolean>;
}

export type SdpMode = "off" | "sandbox" | "live";

export function sdpModeFromEnv(env: NodeJS.ProcessEnv = process.env): SdpMode {
  const mode = env.SDP_MODE || "off";
  if (mode !== "off" && mode !== "sandbox" && mode !== "live") {
    throw new ConfigurationError(`SDP_MODE must be off, sandbox or live, not "${mode}"`);
  }
  const mainnet = env.STELLAR_NETWORK_PASSPHRASE === Networks.PUBLIC;
  if (mode === "live") {
    if (!mainnet) throw new ConfigurationError("SDP_MODE=live is refused unless the network is mainnet");
    if (!env.SDP_BASE_URL || !env.SDP_API_KEY) {
      throw new ConfigurationError("SDP_MODE=live needs SDP_BASE_URL and SDP_API_KEY");
    }
    // Stub: the real SDP client is issue #517. Booting "live" without it would look like paying.
    throw new ConfigurationError("SDP_MODE=live is not available until the SDP client (#517) is merged");
  }
  if (mode === "sandbox" && mainnet) throw new ConfigurationError("SDP_MODE=sandbox is refused on mainnet");
  return mode;
}

const SELECT = `SELECT external_id AS "externalId", amount::text,
  CASE WHEN cancelled THEN 'cancelled' WHEN ready_at > now() THEN 'pending' ELSE outcome END AS status
  FROM sandbox_payments`;

/** Numbers ending 0001 fail and 0002 are never claimed; every other number is paid. */
export function sandboxAdapter(delayMs = Number(process.env.SDP_SANDBOX_DELAY_MS ?? 0)): PayoutAdapter {
  return {
    async send({ key, contractId, phone, amount }) {
      const outcome = phone.endsWith("0001") ? "failed" : phone.endsWith("0002") ? "unclaimed" : "paid";
      const { rows } = await pool.query<{ external_id: string }>(
        `INSERT INTO sandbox_payments (external_id, idempotency_key, contract_id, amount, outcome, ready_at)
         VALUES ($1, $2, $3, $4, $5, now() + $6 * interval '1 millisecond')
         ON CONFLICT (idempotency_key) DO UPDATE SET idempotency_key = excluded.idempotency_key
         RETURNING external_id`,
        [`sbx-${randomUUID()}`, key, contractId, amount, outcome, delayMs],
      );
      return { externalId: rows[0]!.external_id };
    },
    async get(externalId) {
      return (await pool.query<ProviderPayment>(`${SELECT} WHERE external_id = $1`, [externalId])).rows[0] ?? null;
    },
    async list(contractId) {
      return (await pool.query<ProviderPayment>(`${SELECT} WHERE contract_id = $1`, [contractId])).rows;
    },
    async cancel(externalId) {
      const { rowCount } = await pool.query(
        `UPDATE sandbox_payments SET cancelled = true
         WHERE external_id = $1 AND NOT (outcome = 'paid' AND ready_at <= now() AND NOT cancelled)`,
        [externalId],
      );
      return (rowCount ?? 0) > 0;
    },
  };
}

export function adapterFor(mode: SdpMode): PayoutAdapter | null {
  return mode === "sandbox" ? sandboxAdapter() : null;
}
