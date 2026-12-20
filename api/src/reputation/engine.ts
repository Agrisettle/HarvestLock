/**
 * Reputation v2 (#568): a deterministic rules engine computed from
 * `standing_events` — on-time deliveries, defaults, disputes won/lost,
 * cancellations and forfeitures — instead of trusting whatever
 * `party_standing` happens to hold after a sequence of incremental writes.
 * Pure and side-effect-free on purpose: given the same events, it must
 * always produce the same score, regardless of the order those events were
 * *read* in (the property `recompute.ts`'s test pins) or which process
 * computed it. All state (reading events, persisting the recomputed score)
 * lives in `db/reputation.ts` and `recompute.ts`; this module never touches
 * Postgres.
 *
 * "Same events always give the same score" means same *set* of events, not
 * same insertion order — two differently-ordered arrays of the same rows
 * must score identically. That's why every event carries its own
 * `occurredAt`/`id` and `computeStanding` sorts by those before reducing,
 * rather than trusting the order the caller happened to pass them in.
 */

export type StandingEventType =
  | "buyer_default"
  | "cooperative_forfeiture"
  | "on_time_delivery"
  | "dispute_won"
  | "dispute_lost"
  | "cancellation";

export interface StandingEventInput {
  /** `standing_events.id` — the engine's own tie-breaker for a stable sort, never a score input. */
  id: string | number;
  contractId: string;
  eventType: StandingEventType;
  /** ISO string or epoch millis; only ever used to order events, never compared against "now". */
  occurredAt: string | number;
  /** True once an appeal for this event was granted — the engine excludes the event's score effect entirely, it doesn't just forgive the bar. */
  appealGranted?: boolean;
}

/**
 * One versioned ruleset. Scores are unitless and only ever compared within
 * the same `version` — bumping the version is how a rule change (a
 * reweighted penalty, a new strike threshold) ships without silently
 * reinterpreting history; `recompute.ts --diff` is what shows the effect of
 * moving an address from one version to another.
 */
export interface ScoringRules {
  version: string;
  /** Added to the running score per event type; on-time deliveries are the only positive entry. */
  weights: Record<StandingEventType, number>;
  /** Cooperative forfeitures before an automatic bar — mirrors FORFEITURE_STRIKES_BEFORE_BAR in db/reputation.ts. */
  forfeitureStrikesBeforeBar: number;
  /** A buyer default bars immediately, same as the v1 behavior in db/reputation.ts. */
  buyerDefaultBarsImmediately: boolean;
}

export const RULES_V1: ScoringRules = Object.freeze({
  version: "v1",
  weights: Object.freeze({
    buyer_default: -100,
    cooperative_forfeiture: -40,
    on_time_delivery: 5,
    dispute_won: 10,
    dispute_lost: -15,
    cancellation: -5,
  }),
  forfeitureStrikesBeforeBar: 3,
  buyerDefaultBarsImmediately: true,
});

export interface ComputedStanding {
  address: string;
  rulesVersion: string;
  score: number;
  strikeCount: number;
  onTimeDeliveryCount: number;
  disputesWon: number;
  disputesLost: number;
  cancellations: number;
  barred: boolean;
  barredReason: string | null;
  /** The event that triggered the bar, if any — what an appeal has to name. */
  barringEventId: string | number | null;
}

function sortKey(e: StandingEventInput): string {
  const at = typeof e.occurredAt === "number" ? new Date(e.occurredAt).toISOString() : e.occurredAt;
  // String ids sort correctly as strings; numeric (bigserial) ids are
  // padded so "9" doesn't sort after "10" — ids never exceed this width in
  // practice, and even if one did, it would only affect the engine's own
  // ordering, not row-level correctness in Postgres.
  const id = String(e.id).padStart(20, "0");
  return `${at}#${id}`;
}

/**
 * Replays every event for one address against `rules`, in a deterministic
 * order, and returns the resulting standing. `events` must already be
 * filtered to one address — this never groups by address itself, so a
 * caller that wants every address recomputed drives this once per address
 * (see `recompute.ts`).
 */
export function computeStanding(address: string, events: StandingEventInput[], rules: ScoringRules = RULES_V1): ComputedStanding {
  const ordered = [...events].sort((a, b) => sortKey(a).localeCompare(sortKey(b)));

  let score = 0;
  let strikeCount = 0;
  let onTimeDeliveryCount = 0;
  let disputesWon = 0;
  let disputesLost = 0;
  let cancellations = 0;
  let barred = false;
  let barredReason: string | null = null;
  let barringEventId: string | number | null = null;

  for (const e of ordered) {
    if (e.appealGranted) continue;

    score += rules.weights[e.eventType];

    switch (e.eventType) {
      case "on_time_delivery":
        onTimeDeliveryCount += 1;
        break;
      case "dispute_won":
        disputesWon += 1;
        break;
      case "dispute_lost":
        disputesLost += 1;
        break;
      case "cancellation":
        cancellations += 1;
        break;
      case "cooperative_forfeiture":
        strikeCount += 1;
        if (!barred && strikeCount >= rules.forfeitureStrikesBeforeBar) {
          barred = true;
          barredReason = "cooperative_forfeiture_3x";
          barringEventId = e.id;
        }
        break;
      case "buyer_default":
        if (!barred && rules.buyerDefaultBarsImmediately) {
          barred = true;
          barredReason = "buyer_default";
          barringEventId = e.id;
        }
        break;
    }
  }

  return {
    address,
    rulesVersion: rules.version,
    score,
    strikeCount,
    onTimeDeliveryCount,
    disputesWon,
    disputesLost,
    cancellations,
    barred,
    barredReason,
    barringEventId,
  };
}
