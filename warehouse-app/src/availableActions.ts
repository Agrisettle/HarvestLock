import { useEffect, useState } from "react";
import { getAvailableActions } from "./api";

/**
 * What the current wallet may do on a commitment right now, as answered by
 * the API (`GET /commitments/:id/available-actions`, issue #607). Components
 * render buttons from this and carry no status or deadline rules of their
 * own. Mirrors api/src/availableActions.ts; apps in this repo keep their own
 * copy of shared types (see the note in api.ts).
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
  reason: string | null;
}

export type AvailableActions = Record<ActionName, ActionAvailability>;

export interface AvailableActionsResponse {
  party: string;
  status: string;
  /** "api-fallback" means the contract did not answer and the API's reference rules did. */
  source: "contract" | "api-fallback";
  actions: AvailableActions;
}

export type ActionsState =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; response: AvailableActionsResponse };

/**
 * Fetches availability for the connected wallet and refetches whenever the
 * commitment is reloaded (`version` changes). With no wallet there is
 * nothing to ask about, so every action stays hidden. On failure the
 * buttons stay hidden too (fail closed) and the message is shown.
 */
export function useAvailableActions(contractId: string, walletAddress: string | null, version: unknown): ActionsState {
  const [result, setResult] = useState<ActionsState>({ state: "idle" });
  useEffect(() => {
    if (!walletAddress) {
      setResult({ state: "idle" });
      return;
    }
    let cancelled = false;
    setResult({ state: "loading" });
    getAvailableActions(contractId, walletAddress)
      .then((response) => {
        if (!cancelled) setResult({ state: "ready", response });
      })
      .catch((err: unknown) => {
        if (!cancelled) setResult({ state: "error", message: err instanceof Error ? err.message : String(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [contractId, walletAddress, version]);
  return result;
}

export function actionsOf(state: ActionsState): AvailableActions | null {
  return state.state === "ready" ? state.response.actions : null;
}
