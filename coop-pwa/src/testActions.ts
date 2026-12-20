import type { ActionName, ActionsState, AvailableActions } from "./availableActions";
import { ACTION_NAMES } from "./availableActions";

/**
 * TEST HELPER ONLY. Stands in for the API's answer in component tests so
 * they can say which actions are allowed without a network. It is NOT a
 * second copy of the rules the app uses: the app never imports this file.
 */
export function actions(allowed: ActionName[] = [], reason = "Not available right now."): AvailableActions {
  return Object.fromEntries(
    ACTION_NAMES.map((n) => [n, allowed.includes(n) ? { allowed: true, reason: null } : { allowed: false, reason }]),
  ) as AvailableActions;
}

export const allActions = (): AvailableActions => actions([...ACTION_NAMES]);

/** TEST HELPER ONLY. A resolved `useAvailableActions` result allowing exactly `allowed`. */
export function ready(allowed: ActionName[] = [], party = "GPARTY"): ActionsState {
  return { state: "ready", response: { party, status: "Test", source: "contract", actions: actions(allowed) } };
}

/**
 * TEST HELPER ONLY. For section tests whose scenario is "a commitment in
 * status X": the dispute buttons the API would plausibly allow. Not used by
 * the app, and not a statement of the contract's rules (api/test covers those).
 */
export function disputeActionsFor(status: string): AvailableActions {
  if (status === "Disputed") return actions(["resolve_dispute"]);
  const flaggable = ["Locked", "Advance1Released", "CheckpointPassed", "Advance2Released", "ReadyForDelivery", "Delivered"];
  return flaggable.includes(status) ? actions(["flag_dispute"]) : actions([]);
}

/** TEST HELPER ONLY. The API says nothing is allowed for this wallet on this commitment. */
export const noActions = (): AvailableActions => actions([]);

/**
 * TEST HELPER ONLY. Wraps a test's queued `fetch` mock so requests to
 * `/available-actions` get a fixed answer and do not consume the queued
 * responses meant for the other calls (and are not counted in its calls).
 */
export function withAvailableActions(
  fetchMock: (input: RequestInfo | URL, init?: RequestInit) => unknown,
  allowed: () => ActionName[],
): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.includes("/available-actions")) return (init === undefined ? fetchMock(input) : fetchMock(input, init)) as Promise<Response>;
    const body = { party: "GPARTY", status: "Test", source: "contract", actions: actions(allowed()) };
    return Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body)),
    } as Response);
  }) as typeof fetch;
}
