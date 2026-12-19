/**
 * Shared UI primitives for HarvestLock frontend apps (issue #584).
 */
export function shortenAddress(address: string): string {
  if (address.length <= 10) return address;
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}
