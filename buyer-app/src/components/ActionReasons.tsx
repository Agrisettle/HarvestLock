import type { ActionName } from "../availableActions";
import type { ActionsState } from "../availableActions";

const LABELS: Record<ActionName, string> = {
  lock: "Lock deposit",
  settle: "Settle",
  cancel: "Cancel the commitment",
  reassign_buyer: "Reassign the buyer",
  flag_dispute: "Flag a dispute",
  resolve_dispute: "Resolve the dispute",
  set_allocation: "Set the member allocation",
  claim_advance_1: "Claim advance 1",
  claim_advance_2: "Claim advance 2",
  mark_checkpoint: "Mark the mid-season checkpoint",
  confirm_delivery: "Confirm delivery",
};

/**
 * Explains why an action is missing, using the reason the API returned
 * (issue #607). Renders nothing until availability has loaded; if it could
 * not be loaded, says so, because every action button stays hidden then.
 */
export function ActionReasons({ state, names }: { state: ActionsState; names: ActionName[] }) {
  if (state.state === "error") {
    return (
      <p className="error-banner" role="alert">
        Could not check which actions are available, so action buttons are hidden: {state.message}
      </p>
    );
  }
  if (state.state !== "ready") return null;
  const unavailable = names.filter((n) => !state.response.actions[n].allowed);
  if (unavailable.length === 0) return null;
  return (
    <details className="action-reasons" data-testid="action-reasons">
      <summary>Why are some actions unavailable?</summary>
      <ul>
        {unavailable.map((n) => (
          <li key={n}>
            <strong>{LABELS[n]}:</strong> {state.response.actions[n].reason}
          </li>
        ))}
      </ul>
    </details>
  );
}
