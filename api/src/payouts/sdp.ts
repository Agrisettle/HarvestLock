import { randomUUID } from "node:crypto";
import { Networks } from "@stellar/stellar-sdk";
import { pool } from "../db/pool.js";
import { ConfigurationError } from "../errors.js";
import { SdpClient, SdpError, sdpConfigFromEnv } from "../sdp/client.js";

export type ProviderStatus = "pending" | "paid" | "failed" | "unclaimed" | "cancelled";

export interface ProviderPayment {
  externalId: string;
  status: ProviderStatus;
  amount: string;
  txHash?: string | null;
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
    try {
      sdpConfigFromEnv(env);
    } catch (err) {
      throw new ConfigurationError(err instanceof Error ? err.message : String(err));
    }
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

/** Converts an SDP decimal amount (e.g. "0.1200000") into integer base units. */
export function decimalToUnits(amount: string, decimals: number): string {
  const clean = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(clean)) throw new Error(`invalid SDP amount: ${amount}`);
  const [whole = "0", frac = ""] = clean.split(".");
  if (decimals <= 0) return whole;
  if (frac.length > decimals) {
    const extra = frac.slice(decimals);
    if (/[1-9]/.test(extra)) throw new Error(`SDP amount ${amount} has more than ${decimals} decimals`);
  }
  return (BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0")).toString();
}

function mapPaymentStatus(status: string | undefined): ProviderStatus {
  switch ((status ?? "").toUpperCase()) {
    case "SUCCESS":
    case "PAID":
      return "paid";
    case "FAILED":
      return "failed";
    case "CANCELED":
    case "CANCELLED":
      return "cancelled";
    case "PENDING":
    default:
      return "pending";
  }
}

function paymentFromReceivers(receivers: Awaited<ReturnType<SdpClient["listReceivers"]>>, decimals: number): {
  status: ProviderStatus;
  amount: string;
  txHash: string | null;
} | null {
  const payment = receivers[0]?.payment ?? receivers[0]?.payments?.[0] ?? receivers.find((r) => r.payment)?.payment ?? null;
  if (!payment) return null;
  return {
    status: mapPaymentStatus(payment.status),
    amount: decimalToUnits(payment.amount, decimals),
    txHash: payment.stellar_transaction_id ?? null,
  };
}

export interface LiveSdpAdapterOptions {
  /** SDP reports decimal token amounts; HarvestLock stores integer base units. */
  decimals?: number;
}

/**
 * Real SDP adapter (#517). A payout maps to one SDP disbursement named by its
 * idempotency key, so a retry finds and resumes the same disbursement instead
 * of creating another one.
 */
export function sdpAdapter(client: SdpClient, opts: LiveSdpAdapterOptions = {}): PayoutAdapter {
  const decimals = opts.decimals ?? Number(process.env.SDP_ASSET_DECIMALS ?? 7);

  async function read(externalId: string): Promise<ProviderPayment | null> {
    try {
      const [disbursement, receivers] = await Promise.all([
        client.getDisbursement(externalId),
        client.listReceivers(externalId),
      ]);
      const payment = paymentFromReceivers(receivers, decimals);
      if (!payment) {
        const status = mapPaymentStatus(disbursement.status);
        // Before SDP creates the per-receiver payment record, reconciliation
        // still needs the expected amount rather than a false "0" mismatch.
        const expected = (
          await pool.query<{ amount: string }>("SELECT amount::text AS amount FROM payouts WHERE external_id = $1 LIMIT 1", [
            externalId,
          ])
        ).rows[0];
        return {
          externalId,
          status: status === "paid" ? "pending" : status,
          amount: expected?.amount ?? "0",
          txHash: null,
        };
      }
      return { externalId, ...payment };
    } catch (err) {
      if (err instanceof SdpError && err.status === 404) return null;
      throw err;
    }
  }

  return {
    async send({ key, contractId, phone, amount }) {
      const { rows } = await pool.query<{ external_id: string }>(
        `SELECT external_id FROM sdp_disbursements WHERE idempotency_key = $1`,
        [key],
      );
      if (rows[0]) return { externalId: rows[0].external_id };

      const existingName = await client.findDisbursementByName(key);
      let externalId: string;
      if (existingName) {
        externalId = existingName.id;
      } else {
        const created = await client.createDisbursement({
          name: key,
          idempotencyKey: key,
          registrationContactType: "PHONE_NUMBER",
          receiverRegistrationMessageTemplate:
            "You have a payment waiting from HarvestLock. Open {{.RegistrationLink}} to claim it.",
        });
        externalId = created.id;
      }

      let status = existingName ? (await client.getDisbursement(externalId)).status.toUpperCase() : "DRAFT";
      if (status === "DRAFT") {
        const csv = `phone,id,amount\n${phone.startsWith("+") ? phone : `+${phone}`},${key},${amount}\n`;
        await client.uploadInstructions(externalId, csv);
        status = "READY";
      }
      if (status === "READY" || status === "DRAFT") {
        await client.startDisbursement(externalId);
        status = "STARTED";
      }

      const saved = await pool.query<{ external_id: string }>(
        `INSERT INTO sdp_disbursements (idempotency_key, contract_id, external_id, status)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = now()
         RETURNING external_id`,
        [key, contractId, externalId, status],
      );
      return { externalId: saved.rows[0]?.external_id ?? externalId };
    },
    get: read,
    async list(contractId) {
      const { rows } = await pool.query<{ external_id: string }>(
        "SELECT external_id FROM sdp_disbursements WHERE contract_id = $1 ORDER BY created_at",
        [contractId],
      );
      const out: ProviderPayment[] = [];
      for (const row of rows) {
        const payment = await read(row.external_id);
        if (payment) out.push(payment);
      }
      return out;
    },
    async cancel(externalId) {
      const before = await read(externalId);
      if (!before) return false;
      if (before.status === "paid") return false;
      if (before.status === "cancelled") return true;
      await client.cancelDisbursement(externalId);
      await pool.query("UPDATE sdp_disbursements SET status = 'CANCELED', updated_at = now() WHERE external_id = $1", [
        externalId,
      ]);
      return true;
    },
  };
}

export function adapterFor(mode: SdpMode, env: NodeJS.ProcessEnv = process.env): PayoutAdapter | null {
  if (mode === "sandbox") return sandboxAdapter();
  if (mode === "live") {
    const client = new SdpClient(sdpConfigFromEnv(env));
    return sdpAdapter(client);
  }
  return null;
}
