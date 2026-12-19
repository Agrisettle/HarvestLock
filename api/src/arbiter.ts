import { createHash } from "node:crypto";
import { BadRequestError } from "./errors.js";
import type { ArbiterConfig, ArbitrationState, Commitment, DisputeContext, EscalationConfig } from "./stellar/client.js";

/**
 * Arbiter console (issue #580): what an arbiter signs, which rulings the
 * contract allows, and which actions are open right now. Routes are in
 * arbiterRoutes.ts; the flow is in docs/arbiter-console.md.
 */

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

/**
 * The contract's `DisputeReason::allows_outcome` (#449), copied so the
 * console only offers rulings the contract would accept. The contract
 * still enforces it; this only saves the arbiter a failed simulation.
 */
export const ALLOWED_OUTCOMES: Record<string, readonly RulingOutcome[]> = {
  Grade: [],
  NonDelivery: ["Resume", "CancelAndRefund", "ForfeitToBuyer"],
  Quantity: ["Resume", "SplitFunds", "SettleAsAttested"],
  Payment: ["Resume", "DefaultToCooperative", "SplitFunds", "SettleAsAttested"],
  CounterpartyConduct: RULING_OUTCOMES,
  Other: ["Resume", "CancelAndRefund", "SplitFunds", "SettleAsAttested"],
};

export const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** What an arbiter signs to read their queue for ten minutes. */
export const queueSessionMessage = (address: string, timestampMs: string) => `HarvestLock:arbiter-queue:${address}:${timestampMs}`;

/** The exact text an arbiter signs to declare (no) conflict of interest. Each app builds the same text. */
export function declarationMessage(contractId: string, issuedAt: number, d: { hasConflict: boolean; statement: string }): string {
  return [
    "HarvestLock arbiter declaration v1",
    `contract: ${contractId}`,
    `issued: ${issuedAt}`,
    `conflict: ${d.hasConflict ? "yes" : "none"}`,
    `statement_sha256: ${sha256Hex(d.statement)}`,
  ].join("\n");
}

/** The exact text an arbiter signs for a ruling: the on-chain call it makes, and the hash of its reasons. */
export function rulingMessage(
  contractId: string,
  issuedAt: number,
  r: { method: RulingMethod; outcome: RulingOutcome; cooperativeBps: number; text: string },
): string {
  return [
    "HarvestLock arbiter ruling v1",
    `contract: ${contractId}`,
    `issued: ${issuedAt}`,
    `method: ${r.method}`,
    `outcome: ${r.outcome}`,
    `cooperative_bps: ${r.cooperativeBps}`,
    `text_sha256: ${sha256Hex(r.text)}`,
  ].join("\n");
}

export interface RulingRequest {
  method: RulingMethod;
  outcome: RulingOutcome;
  cooperativeBps: number;
  text: string;
}

/** Validates a ruling's shape; whether it's allowed now is `rulingProblem`'s job. */
export function parseRuling(body: Record<string, unknown>): RulingRequest {
  const method = body.method;
  if (method !== "arbiter_rule" && method !== "arbiter_rule_split") {
    throw new BadRequestError(`method must be "arbiter_rule" or "arbiter_rule_split", got ${String(method)}`);
  }
  const outcome = method === "arbiter_rule_split" ? "SplitFunds" : body.outcome;
  if (typeof outcome !== "string" || !(RULING_OUTCOMES as readonly string[]).includes(outcome)) {
    throw new BadRequestError(`outcome must be one of ${RULING_OUTCOMES.join(", ")}, got ${String(outcome)}`);
  }
  const bps = body.cooperativeBps ?? 0;
  if (typeof bps !== "number" || !Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    throw new BadRequestError(`cooperativeBps must be a whole number from 0 to 10000, got ${String(bps)}`);
  }
  if (outcome !== "SplitFunds" && bps !== 0) {
    throw new BadRequestError(`cooperativeBps must be 0 unless the outcome is SplitFunds`);
  }
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (text === "") throw new BadRequestError("text is required: the ruling's reasons, published with it");
  if ([...text].length > 20_000) throw new BadRequestError("text is longer than 20000 characters");
  return { method, outcome: outcome as RulingOutcome, cooperativeBps: bps, text };
}

export interface ArbitrationView {
  escalation: EscalationConfig | null;
  arbiter: ArbiterConfig | null;
  context: DisputeContext | null;
  arbitration: ArbitrationState | null;
}

/**
 * What this arbiter can do on this dispute at `nowSecs`, mirroring the
 * contract's preconditions:
 *
 * - escalation arbiter (#444): `arbiter_rule` once `now > escalation_deadline`,
 *   with the outcomes the dispute's reason allows;
 * - fee-funded arbiter (#446): `accept_arbitration` once the fee is funded
 *   (`FeeFunded`), then `arbiter_rule_split` while `now <= ruling_deadline`.
 */
export function arbiterActions(c: Commitment, view: ArbitrationView, address: string, nowSecs: number) {
  const disputed = c.status === "Disputed";
  const reason = view.context?.reason ?? null;
  const isEscalation = view.escalation?.arbiter === address;
  const isFunded = view.arbiter?.arbiter === address;
  const escalationDeadline = view.context ? Number(view.context.escalation_deadline) : null;
  const phase = view.arbitration?.phase ?? "None";
  const rulingDeadline = view.arbitration ? Number(view.arbitration.ruling_deadline) : 0;
  return {
    rule:
      isEscalation && disputed
        ? {
            method: "arbiter_rule" as const,
            outcomes: reason ? ALLOWED_OUTCOMES[reason] ?? [] : [],
            opensAfter: escalationDeadline,
            open: escalationDeadline !== null && escalationDeadline > 0 && nowSecs > escalationDeadline,
          }
        : null,
    accept: isFunded && disputed ? { open: phase === "FeeFunded", phase } : null,
    ruleSplit:
      isFunded && disputed
        ? {
            method: "arbiter_rule_split" as const,
            deadline: rulingDeadline || null,
            open: phase === "Accepted" && nowSecs <= rulingDeadline,
          }
        : null,
  };
}

/** Why this ruling can't be made right now, or null if it can. */
export function rulingProblem(actions: ReturnType<typeof arbiterActions>, r: RulingRequest): string | null {
  if (r.method === "arbiter_rule") {
    if (!actions.rule) return "you are not this commitment's escalation arbiter (arbiter_rule)";
    if (!actions.rule.open) return `arbiter_rule opens after the negotiation window, at ${actions.rule.opensAfter ?? "an unknown time"}`;
    if (!actions.rule.outcomes.includes(r.outcome)) {
      return `the dispute's reason allows ${actions.rule.outcomes.join(", ") || "no outcomes"}, not ${r.outcome}`;
    }
    return null;
  }
  if (!actions.ruleSplit) return "you are not this commitment's fee-funded arbiter (arbiter_rule_split)";
  if (!actions.ruleSplit.open) {
    return actions.accept?.phase === "Accepted"
      ? "the ruling window has passed"
      : "accept the arbitration first: arbiter_rule_split needs it accepted";
  }
  return null;
}
