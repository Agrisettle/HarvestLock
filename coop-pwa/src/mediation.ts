/**
 * The exact text a party signs for each mediation write (issue #582).
 * Must match api/src/mediation.ts's `mediationMessage` character for
 * character, or the API refuses the signature; mediation.test.ts pins
 * the same strings the API's tests do.
 */
export type MediationAction =
  | { action: "message"; body: string }
  | { action: "offer"; offerType: "resume" | "split"; cooperativeBps: number | null; body: string }
  | { action: "accept"; offerId: string }
  | { action: "withdraw"; offerId: string };

export function mediationMessage(contractId: string, issuedAt: number, a: MediationAction): string {
  const lines = ["HarvestLock mediation v1", `contract: ${contractId}`, `issued: ${issuedAt}`, `action: ${a.action}`];
  if (a.action === "offer") {
    lines.push(`offer: ${a.offerType}`);
    if (a.offerType === "split") lines.push(`cooperative_bps: ${a.cooperativeBps}`);
  }
  if (a.action === "accept" || a.action === "withdraw") lines.push(`offer_id: ${a.offerId}`);
  if (a.action === "message" || a.action === "offer") lines.push(`text: ${a.body}`);
  return lines.join("\n");
}

/** Builds and signs one action, returning the fields the API expects alongside it. */
export async function signAction(
  sign: (message: string, address: string) => Promise<string>,
  contractId: string,
  address: string,
  action: MediationAction,
  now: () => number = Date.now,
): Promise<{ issuedAt: number; signature: string }> {
  const issuedAt = Math.floor(now() / 1000);
  return { issuedAt, signature: await sign(mediationMessage(contractId, issuedAt, action), address) };
}

/** "92%" for 9200 bps; whole numbers stay whole, otherwise up to two decimals. */
export function bpsPercent(bps: number): string {
  const pct = bps / 100;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(2).replace(/0+$/, "")}%`;
}
