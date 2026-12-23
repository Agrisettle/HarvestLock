import { subscribeCommitmentEvents, type CommitmentEvent } from "./store.js";
import { enqueueWebhookDeliveries } from "../webhooks/webhooks.js";
import { recomputeSchedule, type DeadlineFields } from "../deadlines.js";

/**
 * What happens when an event is recorded (#541-#544 meet here):
 *   - #542: matching webhook subscriptions get a delivery row.
 *   - #544: the deadline schedule is recalculated from the event's
 *     commitment snapshot ("schedule recalculated on every event").
 *
 * Both are best-effort downstream of the committed fact: a failure
 * here is logged, never thrown back into the recorder, and both
 * surfaces self-heal (webhook drain retries are per-delivery rows the
 * hook already enqueued; the deadline sweep recomputes from live
 * reads). RPC events carry no commitment view, so they fan out to
 * webhooks only — the sweep covers their schedule effect.
 */

type Log = (err: unknown, msg: string) => void;

export interface EventHookDeps {
  enqueueWebhooks?: (event: CommitmentEvent) => Promise<number>;
  recomputeDeadlines?: (event: CommitmentEvent, fields: DeadlineFields) => Promise<unknown>;
  log?: Log;
}

/** Extracts deadline fields from an observed/snapshot event payload, or null for RPC events. */
export function deadlineFieldsFromEvent(event: CommitmentEvent): DeadlineFields | null {
  const raw =
    (event.payload as { commitment?: Record<string, unknown> }).commitment ??
    (event.source === "observed" ? (event.payload as Record<string, unknown>) : undefined);
  if (!raw || typeof raw !== "object") return null;
  const num = (v: unknown): bigint | number | string => (typeof v === "string" || typeof v === "number" || typeof v === "bigint" ? (v as never) : 0);
  const bool = (v: unknown): boolean => v === true;
  const fields: DeadlineFields = {
    status: typeof raw.status === "string" ? raw.status : (event.statusTo ?? ""),
    buyer: typeof raw.buyer === "string" ? raw.buyer : (event.buyerAddress ?? ""),
    cooperative: typeof raw.cooperative === "string" ? raw.cooperative : (event.cooperativeAddress ?? ""),
    warehouse_operator:
      typeof raw.warehouse_operator === "string" ? raw.warehouse_operator : (event.warehouseAddress ?? ""),
    delivery_deadline: num(raw.delivery_deadline),
    advance1_deadline: num(raw.advance1_deadline),
    advance1_claimed: bool(raw.advance1_claimed),
    advance1_expired: bool(raw.advance1_expired),
    advance2_deadline: num(raw.advance2_deadline),
    advance2_claimed: bool(raw.advance2_claimed),
    advance2_expired: bool(raw.advance2_expired),
    remainder_deadline: num(raw.remainder_deadline),
    remainder_funded: bool(raw.remainder_funded),
    fx_resolved: bool(raw.fx_resolved),
    fx_shortfall_amount: num(raw.fx_shortfall_amount),
    fx_shortfall_funded: bool(raw.fx_shortfall_funded),
    fx_shortfall_deadline: num(raw.fx_shortfall_deadline),
    dispute_deadline: num(raw.dispute_deadline),
  };
  if (!fields.status || !fields.buyer || !fields.cooperative) return null;
  return fields;
}

export async function handleRecordedEvent(event: CommitmentEvent, deps: EventHookDeps = {}): Promise<void> {
  const log = deps.log ?? ((err, msg) => console.warn(msg, err));
  try {
    await (deps.enqueueWebhooks ?? enqueueWebhookDeliveries)(event);
  } catch (err) {
    log(err, `webhook fan-out failed for event ${event.id}`);
  }
  const fields = deadlineFieldsFromEvent(event);
  if (fields) {
    try {
      await (deps.recomputeDeadlines ?? ((e, f) => recomputeSchedule(e.contractId, f)))(event, fields);
    } catch (err) {
      log(err, `deadline recomputation failed for event ${event.id}`);
    }
  }
}

let registered = false;
const inFlight = new Set<Promise<void>>();

/** Waits for event fan-out already started by this process (shutdown/tests). */
export async function drainEventHooks(): Promise<void> {
  while (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
  }
}

/** Wires the bus listener once per process. Called from server/worker/backfill entry points. */
export function registerEventHooks(deps: EventHookDeps = {}): void {
  if (registered) return;
  registered = true;
  subscribeCommitmentEvents((event) => {
    const pending = handleRecordedEvent(event, deps);
    inFlight.add(pending);
    void pending.finally(() => inFlight.delete(pending));
  });
}
