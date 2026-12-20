/**
 * Arbiter console (issue #580): signed messages, hashing, and API client
 * calls. Mirrors api/src/arbiter.ts and api/src/arbiterRoutes.ts.
 */

const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:3000";

export const RULING_OUTCOMES = [
  "Resume",
  "CancelAndRefund",
  "ForfeitToBuyer",
  "DefaultToCooperative",
  "SplitFunds",
  "SettleAsAttested",
] as const;

export type RulingOutcome = (typeof RULING_OUTCOMES)[number];
export type RulingMethod = "arbiter_rule" | "arbiter_rule_split";

export const ALLOWED_OUTCOMES: Record<string, readonly RulingOutcome[]> = {
  Grade: [],
  NonDelivery: ["Resume", "CancelAndRefund", "ForfeitToBuyer"],
  Quantity: ["Resume", "SplitFunds", "SettleAsAttested"],
  Payment: ["Resume", "DefaultToCooperative", "SplitFunds", "SettleAsAttested"],
  CounterpartyConduct: RULING_OUTCOMES,
  Other: ["Resume", "CancelAndRefund", "SplitFunds", "SettleAsAttested"],
};

export interface ArbiterDeclaration {
  id: string;
  arbiter: string;
  hasConflict: boolean;
  statement: string;
  signedMessage: string;
  signature: string;
  createdAt: string;
}

export interface ArbiterRuling {
  id: string;
  arbiter: string;
  declarationId: string;
  method: RulingMethod;
  outcome: RulingOutcome;
  cooperativeBps: number;
  text: string;
  textSha256: string;
  signedMessage: string;
  signature: string;
  createdAt: string;
  txHash: string | null;
  executedAt: string | null;
}

export interface PublicRuling extends ArbiterRuling {
  declaration: ArbiterDeclaration;
}

export interface ArbiterDisputeActions {
  rule: {
    method: "arbiter_rule";
    outcomes: RulingOutcome[];
    opensAfter: number | null;
    open: boolean;
  } | null;
  accept: {
    open: boolean;
    phase: string;
  } | null;
  ruleSplit: {
    method: "arbiter_rule_split";
    deadline: number | null;
    open: boolean;
  } | null;
}

export interface ArbiterDispute {
  contractId: string;
  buyer: string;
  cooperative: string;
  warehouseOperator: string;
  disputeDeadline: string;
  reason: string | null;
  escalated: boolean;
  arbitration: {
    phase: string;
    rulingDeadline: string;
    bondHeld: string;
  } | null;
  fee: {
    amount: string;
    bondAmount: string;
    rulingWindowSecs: string;
  } | null;
  actions: ArbiterDisputeActions;
  declaration: ArbiterDeclaration | null;
  rulings: ArbiterRuling[];
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function queueSessionMessage(address: string, timestampMs: string): string {
  return `HarvestLock:arbiter-queue:${address}:${timestampMs}`;
}

export async function declarationMessage(
  contractId: string,
  issuedAt: number,
  d: { hasConflict: boolean; statement: string },
): Promise<string> {
  return [
    "HarvestLock arbiter declaration v1",
    `contract: ${contractId}`,
    `issued: ${issuedAt}`,
    `conflict: ${d.hasConflict ? "yes" : "none"}`,
    `statement_sha256: ${await sha256Hex(d.statement)}`,
  ].join("\n");
}

export async function rulingMessage(
  contractId: string,
  issuedAt: number,
  r: { method: RulingMethod; outcome: RulingOutcome; cooperativeBps: number; text: string },
): Promise<string> {
  return [
    "HarvestLock arbiter ruling v1",
    `contract: ${contractId}`,
    `issued: ${issuedAt}`,
    `method: ${r.method}`,
    `outcome: ${r.outcome}`,
    `cooperative_bps: ${r.cooperativeBps}`,
    `text_sha256: ${await sha256Hex(r.text)}`,
  ].join("\n");
}

async function readJson<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
  if (!res.ok) {
    throw new Error(body.message || body.error || `Request failed (${res.status})`);
  }
  return body as T;
}

export async function listArbiterDisputes(
  address: string,
  timestamp: string,
  signature: string,
): Promise<{ arbiter: string; disputes: ArbiterDispute[] }> {
  const res = await fetch(`${API_URL}/arbiters/${encodeURIComponent(address)}/disputes`, {
    headers: { "x-timestamp": timestamp, "x-signature": signature },
  });
  return readJson(res);
}

export async function submitArbiterDeclaration(
  contractId: string,
  payload: {
    arbiterPublicKey: string;
    hasConflict: boolean;
    statement: string;
    issuedAt: number;
    signature: string;
  },
): Promise<ArbiterDeclaration> {
  const res = await fetch(`${API_URL}/commitments/${encodeURIComponent(contractId)}/arbiter/declarations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return readJson(res);
}

export async function buildAcceptArbitrationTx(contractId: string, sourcePublicKey: string): Promise<{ xdr: string }> {
  const res = await fetch(`${API_URL}/commitments/${encodeURIComponent(contractId)}/tx/accept-arbitration`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sourcePublicKey }),
  });
  return readJson(res);
}

export async function submitArbiterRuling(
  contractId: string,
  payload: {
    arbiterPublicKey: string;
    method: RulingMethod;
    outcome: RulingOutcome;
    cooperativeBps: number;
    text: string;
    issuedAt: number;
    signature: string;
  },
): Promise<{ ruling: ArbiterRuling; xdr: string }> {
  const res = await fetch(`${API_URL}/commitments/${encodeURIComponent(contractId)}/arbiter/rulings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return readJson(res);
}

export async function recordRulingExecution(
  contractId: string,
  rulingId: string,
  txHash: string,
): Promise<ArbiterRuling> {
  const res = await fetch(
    `${API_URL}/commitments/${encodeURIComponent(contractId)}/arbiter/rulings/${encodeURIComponent(rulingId)}/execution`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txHash }),
    },
  );
  return readJson(res);
}

export async function getPublicRulings(contractId: string): Promise<{ contractId: string; rulings: PublicRuling[] }> {
  const res = await fetch(`${API_URL}/commitments/${encodeURIComponent(contractId)}/rulings`);
  return readJson(res);
}
