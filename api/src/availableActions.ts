import type { Commitment } from "./stellar/client.js";

/**
 * Which buttons a party can press on a commitment right now (issue #607).
 * The apps render purely from this answer and hold no status or deadline
 * rules of their own, so the three apps can no longer disagree.
 *
 * Source of truth, in order:
 *   1. The contract's own `available_actions(party)` read, when the deployed
 *      contract exposes it and its answer parses into the shape below.
 *   2. `deriveAvailableActions`, a REFERENCE FALLBACK written here from the
 *      rules the three apps used to duplicate (lib.rs state ranges for
 *      cancel / reassign_buyer / flag_dispute plus the lock and settle
 *      rules). It is NOT contract behaviour: the response says so with
 *      `source: "api-fallback"`. Once every deployment exposes
 *      `available_actions`, delete the fallback.
 */
export const ACTION_NAMES = [
  "lock",
  "settle",
  "cancel",
  "reassign_buyer",
  "flag_dispute",
  "resolve_dispute",
  "set_allocation",
  "claim_advance_1",
  "claim_advance_2",
  "mark_checkpoint",
  "confirm_delivery",
] as const;
export type ActionName = (typeof ACTION_NAMES)[number];

export interface ActionAvailability {
  allowed: boolean;
  /** Always present when `allowed` is false; plain language, safe to show. */
  reason: string | null;
}

export type AvailableActions = Record<ActionName, ActionAvailability>;

export interface AvailableActionsResponse {
  party: string;
  status: string;
  source: "contract" | "api-fallback";
  actions: AvailableActions;
}

const CANCEL_RANGE = new Set([
  "Draft",
  "Locked",
  "Advance1Released",
  "CheckpointPassed",
  "Advance2Released",
  "ReadyForDelivery",
]);
const DISPUTE_RANGE = new Set([
  "Locked",
  "Advance1Released",
  "CheckpointPassed",
  "Advance2Released",
  "ReadyForDelivery",
  "Delivered",
]);

function yes(): ActionAvailability {
  return { allowed: true, reason: null };
}
function no(reason: string): ActionAvailability {
  return { allowed: false, reason };
}

/** Pure reference fallback. `nowSecs` is accepted so deadline-gated rules slot in without a signature change. */
export type ActionInput = Pick<Commitment, "status" | "buyer" | "cooperative" | "warehouse_operator"> &
  Partial<
    Pick<
      Commitment,
      | "advance1_deadline"
      | "advance1_claimed"
      | "advance1_expired"
      | "advance2_deadline"
      | "advance2_claimed"
      | "advance2_expired"
      | "remainder_funded"
    >
  >;

const FROZEN = new Set(["Disputed", "Settled", "Cancelled", "Defaulted", "Forfeited"]);

/**
 * Claim rule, preserved from the rule coop-pwa used to carry: not already
 * claimed or expired, window opened (deadline != 0) and strictly before the
 * deadline. Disputed and finished commitments are frozen.
 */
function claimAvailability(
  tranche: 1 | 2,
  status: string,
  deadline: bigint | undefined,
  claimed: boolean | undefined,
  expired: boolean | undefined,
  nowSecs: number,
): ActionAvailability {
  if (FROZEN.has(status)) return no(`Advance ${tranche} cannot be claimed while the commitment is ${status}.`);
  if (claimed) return no(`Advance ${tranche} has already been claimed.`);
  if (expired) return no(`The claim window for advance ${tranche} has expired.`);
  if (deadline === undefined || deadline === 0n) return no(`The claim window for advance ${tranche} has not opened yet.`);
  if (BigInt(nowSecs) >= deadline) return no(`The claim window for advance ${tranche} has closed.`);
  return yes();
}

export function deriveAvailableActions(c: ActionInput, party: string, nowSecs: number): AvailableActions {
  const isParty = party === c.buyer || party === c.cooperative || party === c.warehouse_operator;
  const notParty = "Only the buyer, cooperative or warehouse operator on this commitment can do this.";
  const wrongStatus = (what: string) => no(`${what} is not available while the commitment is ${c.status}.`);

  const lock =
    c.status !== "Draft"
      ? no(`The deposit can only be locked while the commitment is Draft (it is ${c.status}).`)
      : party !== c.buyer
        ? no("Only the buyer can lock the deposit.")
        : yes();

  const settle =
    c.status !== "Delivered"
      ? no(`Settlement opens once delivery is confirmed (the commitment is ${c.status}).`)
      : yes();

  const cancel = !CANCEL_RANGE.has(c.status) ? wrongStatus("Cancelling") : !isParty ? no(notParty) : yes();
  const reassign_buyer = !CANCEL_RANGE.has(c.status) ? wrongStatus("Reassigning the buyer") : !isParty ? no(notParty) : yes();
  const flag_dispute = !DISPUTE_RANGE.has(c.status)
    ? c.status === "Draft"
      ? no("Nothing is escrowed yet, so there is nothing to dispute.")
      : wrongStatus("Raising a dispute")
    : !isParty
      ? no(notParty)
      : yes();
  const resolve_dispute =
    c.status !== "Disputed" ? no("There is no open dispute to resolve.") : !isParty ? no(notParty) : yes();
  const set_allocation =
    c.status !== "Draft"
      ? no(`The allocation can only be set while the commitment is Draft (it is ${c.status}).`)
      : party !== c.cooperative
        ? no("Only the cooperative can set the member allocation.")
        : yes();

  const claim_advance_1 = claimAvailability(1, c.status, c.advance1_deadline, c.advance1_claimed, c.advance1_expired, nowSecs);
  const claim_advance_2 = claimAvailability(2, c.status, c.advance2_deadline, c.advance2_claimed, c.advance2_expired, nowSecs);
  const mark_checkpoint =
    c.status === "Advance1Released"
      ? yes()
      : no(`The mid-season checkpoint can only be marked after advance 1 is released (the commitment is ${c.status}).`);
  const confirm_delivery =
    c.status !== "ReadyForDelivery"
      ? no(`Delivery can only be confirmed once the commitment is ReadyForDelivery (it is ${c.status}).`)
      : !c.remainder_funded
        ? no("The buyer has not funded the remainder yet, so delivery cannot be confirmed.")
        : yes();

  return {
    lock,
    settle,
    cancel,
    reassign_buyer,
    flag_dispute,
    resolve_dispute,
    set_allocation,
    claim_advance_1,
    claim_advance_2,
    mark_checkpoint,
    confirm_delivery,
  };
}

/**
 * Parses the contract's raw `available_actions` answer. UNVERIFIED SHAPE:
 * accepts a list of action-name strings (or one-element enum arrays), meaning
 * "these are allowed", and/or objects `{ action, allowed?, reason? }`. Any
 * other shape returns null so the caller falls back instead of guessing.
 * Actions the contract does not mention are reported as unavailable with a
 * generic reason.
 */
export function parseContractActions(raw: unknown): AvailableActions | null {
  if (!Array.isArray(raw)) return null;
  const known = new Set<string>(ACTION_NAMES);
  const result = Object.fromEntries(
    ACTION_NAMES.map((n) => [n, no("The contract does not offer this action right now.")]),
  ) as AvailableActions;
  for (const entry of raw) {
    let name: unknown = entry;
    let allowed = true;
    let reason: string | null = null;
    if (Array.isArray(entry) && entry.length === 1) name = entry[0];
    else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const o = entry as { action?: unknown; allowed?: unknown; reason?: unknown };
      name = o.action;
      if (typeof o.allowed === "boolean") allowed = o.allowed;
      if (typeof o.reason === "string") reason = o.reason;
    }
    if (typeof name !== "string" || !known.has(name)) return null;
    result[name as ActionName] = allowed ? yes() : no(reason ?? "The contract does not offer this action right now.");
  }
  return result;
}

export interface AvailableActionsDeps {
  getCommitment: (contractId: string) => Promise<Commitment>;
  getRaw: (contractId: string, party: string) => Promise<unknown>;
  now?: () => number;
}

export async function resolveAvailableActions(
  contractId: string,
  party: string,
  deps: AvailableActionsDeps,
): Promise<AvailableActionsResponse> {
  const commitment = await deps.getCommitment(contractId);
  try {
    const parsed = parseContractActions(await deps.getRaw(contractId, party));
    if (parsed) return { party, status: commitment.status, source: "contract", actions: parsed };
  } catch {
    // Method missing on this deployment, or the call failed: use the fallback.
  }
  const nowSecs = Math.floor((deps.now?.() ?? Date.now()) / 1000);
  return {
    party,
    status: commitment.status,
    source: "api-fallback",
    actions: deriveAvailableActions(commitment, party, nowSecs),
  };
}
