import type { Commitment } from "./stellar/client.js";
import {
  recordBuyerDefault,
  recordCooperativeForfeiture,
  recordStandingEvent,
  recomputeStanding,
  getStanding,
  type PartyStanding,
} from "./db/reputation.js";

// "Settled" added alongside the original two (#568): still a terminal
// status this function reacts to, it just carries a positive v2 score
// event instead of a v1 bar/strike — see the Settled branch below.
const TERMINAL_STATUSES_WITH_CONSEQUENCES = new Set(["Defaulted", "Forfeited", "Settled"]);

/**
 * Applies the buyer-default/cooperative-forfeiture reputation consequence
 * for a commitment, exactly once per (contract, event type). Call this
 * after `upsertCommitment` whenever the observed status is terminal.
 *
 * `previousStatus` is intentionally not consulted: idempotency lives in
 * `standing_events`' UNIQUE constraint, checked by each record* function.
 * Comparing against the previous cached status was wrong in both
 * directions — two concurrent first reads of an already-terminal contract
 * could both see `null` and double-strike, and a write that failed after
 * the cache said Defaulted/Forfeited was never retried because every
 * later read saw the status "unchanged". The parameter is kept so callers
 * that already have it don't need a second read; it has no effect on
 * whether a consequence is recorded.
 *
 * Deliberately observation-triggered, not backed by a chain indexer or
 * background watcher — same caveat `api/README.md` already documents for
 * the commitments cache itself (can go stale for a contract nobody has
 * read recently). A default/forfeiture nobody ever calls `GET` or
 * `/transactions/submit?refreshContractId` on won't be recorded here
 * until someone does. Acceptable for now, same reasoning as the cache
 * staleness: no real usage yet to justify building a poller ahead of it.
 */
export async function applyReputationConsequences(
  contractId: string,
  _previousStatus: string | null,
  commitment: Commitment,
): Promise<void> {
  if (!TERMINAL_STATUSES_WITH_CONSEQUENCES.has(commitment.status)) return;

  if (commitment.status === "Defaulted") {
    await recordBuyerDefault(commitment.buyer, contractId);
    // Reputation v2 (#568): mirrors the same event into the general,
    // engine-replayable log, so a v1 bar and the v2 score are always
    // computed from the same facts. Best-effort: a failure here must not
    // undo the v1 bar recordBuyerDefault already committed above — v2 scoring
    // catches up next time this address is recomputed (scripts/recompute-reputation.ts).
    await recordStandingEvent(commitment.buyer, contractId, "buyer_default").catch(() => {});
    await recomputeStanding(commitment.buyer).catch(() => {});
  } else if (commitment.status === "Forfeited") {
    await recordCooperativeForfeiture(commitment.cooperative, contractId);
    await recordStandingEvent(commitment.cooperative, contractId, "cooperative_forfeiture").catch(() => {});
    await recomputeStanding(commitment.cooperative).catch(() => {});
  } else if (commitment.status === "Settled") {
    // A clean settlement is the positive counterpart (#568's scope
    // explicitly lists on-time deliveries) — recorded for both named
    // parties' v2 score, same best-effort discipline as the two branches
    // above. Not a TERMINAL_STATUSES_WITH_CONSEQUENCES entry's original
    // pair: Settled carries no v1 bar/strike consequence, only a v2 score
    // effect.
    await recordStandingEvent(commitment.cooperative, contractId, "on_time_delivery").catch(() => {});
    await recomputeStanding(commitment.cooperative).catch(() => {});
  }
}

export { getStanding, type PartyStanding };
