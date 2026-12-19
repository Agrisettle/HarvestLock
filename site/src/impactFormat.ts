/** Formatting for the impact stats section (issue #577). */

/** Where each figure's method is written down: docs/impact-stats.md, one heading per figure. */
export const METHOD_URL = "https://github.com/Agrisettle/HarvestLock/blob/main/docs/impact-stats.md";

const TOKEN_DECIMALS = 7;

/** Integer base units (7 decimals, the Stellar convention) to "1,234.56". Exact: BigInt, no float. */
export function formatAmount(baseUnits: string): string {
  let value: bigint;
  try {
    value = BigInt(baseUnits);
  } catch {
    return baseUnits;
  }
  const scale = 10n ** BigInt(TOKEN_DECIMALS);
  const cents = (value * 100n) / scale;
  const whole = cents / 100n;
  const frac = (cents % 100n).toString().padStart(2, "0");
  return `${whole.toLocaleString("en-GB")}.${frac}`;
}

/** Seconds to a short human duration: "3 days 4 h", "5 h 10 min", "12 min". */
export function formatDuration(secs: number): string {
  const mins = Math.round(secs / 60);
  const days = Math.floor(mins / 1440);
  const hours = Math.floor((mins % 1440) / 60);
  const rest = mins % 60;
  if (days > 0) return `${days} ${days === 1 ? "day" : "days"}${hours ? ` ${hours} h` : ""}`;
  if (hours > 0) return `${hours} h${rest ? ` ${rest} min` : ""}`;
  return `${rest} min`;
}
