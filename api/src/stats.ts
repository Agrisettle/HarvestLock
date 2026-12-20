import { Networks } from "@stellar/stellar-sdk";
import type { Commitment } from "./stellar/client.js";

/**
 * Public impact statistics (issue #577), served by `GET /stats` and shown
 * on the public site. docs/impact-stats.md is the method each figure
 * links to; keep the two in step.
 *
 * Each API instance serves exactly one network (STELLAR_NETWORK_PASSPHRASE),
 * so testnet and mainnet figures can never be mixed: every response says
 * which network it describes, and the site files it under that heading.
 *
 * Figures are recomputed at most once a day (`STATS_TTL_MS`): a full run
 * reads every known commitment's live on-chain state, which is too
 * expensive to repeat per page view.
 */
export const STATS_TTL_MS = 24 * 60 * 60 * 1000;

export type StatsNetwork = "testnet" | "mainnet" | "other";

/** One cached commitment row: `contract_id`, `token_address` and `total_amount` are fixed at initialize. */
export interface StatsCommitmentRow {
  contract_id: string;
  token_address: string;
  total_amount: string;
  status: string;
}

export interface TokenVolume {
  token: string;
  /** Sum of `total_amount` over every known commitment in this token. */
  committed: string;
  /** Sum of `total_amount` over commitments that reached `Settled`. */
  settled: string;
  /** Owed to cooperatives by the contract's own figures; see `cooperativeAmount`. */
  paidToCooperatives: string;
}

export interface ImpactStats {
  network: StatsNetwork;
  generatedAt: string;
  commitments: {
    total: number;
    /** Draft, Locked, InTransit, Delivered or Disputed: still in progress. */
    active: number;
    settled: number;
    /** Cancelled, Defaulted or Forfeited: ended without settling. */
    ended: number;
    /** Known to the API but whose on-chain state couldn't be read this run. */
    unreadable: number;
  };
  /** Per settlement token: amounts in different tokens are never added together. */
  volume: TokenVolume[];
  /**
   * Null until real member payouts exist, never 0. The payout ledger
   * (migration 016) is there, but SDP_MODE=live is refused until the SDP
   * client (#517) lands, so its rows are sandbox payments or cash records.
   */
  paymentsToMembers: null;
  payout: {
    /** Median seconds from delivery confirmed to settlement, as first observed by the API. */
    medianSecs: number | null;
    sampleSize: number;
  };
}

const ACTIVE = new Set(["Draft", "Locked", "InTransit", "Delivered", "Disputed"]);
const ENDED = new Set(["Cancelled", "Defaulted", "Forfeited"]);

export function statsNetwork(passphrase: string): StatsNetwork {
  if (passphrase === Networks.TESTNET) return "testnet";
  if (passphrase === Networks.PUBLIC) return "mainnet";
  return "other";
}

const bps = (total: bigint, b: number) => (total * BigInt(b)) / 10_000n;

/**
 * What the contract says the cooperative is owed, from its live state:
 *
 * - Settled: the settlement figure, `fx_adjusted_total` when the FX
 *   conversion ran, otherwise `total_amount × settlement_bps`. This is the
 *   whole amount owed including advances already paid (`settle` pays the
 *   remainder), so advances aren't added again.
 * - Anything else: advances claimed so far (`total_amount × advanceN_bps`
 *   for each claimed tranche), which have left escrow for the cooperative.
 *
 * It is the contract's computed figure, not a sum of transfer events: a
 * member pool withheld at settlement, if configured, is counted here
 * rather than under members (see docs/impact-stats.md).
 */
export function cooperativeAmount(c: Commitment): bigint {
  if (c.status === "Settled") {
    return c.fx_resolved ? BigInt(c.fx_adjusted_total) : bps(BigInt(c.total_amount), c.settlement_bps);
  }
  let paid = 0n;
  if (c.advance1_claimed) paid += bps(BigInt(c.total_amount), c.advance1_bps);
  if (c.advance2_claimed) paid += bps(BigInt(c.total_amount), c.advance2_bps);
  return paid;
}

export function median(values: readonly number[]): number | null {
  const finite = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (finite.length === 0) return null;
  const mid = Math.floor(finite.length / 2);
  const upper = finite[mid] as number;
  return finite.length % 2 === 1 ? upper : ((finite[mid - 1] as number) + upper) / 2;
}

export interface StatsInputs {
  rows: readonly StatsCommitmentRow[];
  /** Live on-chain state by contract ID; `null` (or absent) when the read failed. */
  chain: ReadonlyMap<string, Commitment | null>;
  payoutDurationsSecs: readonly number[];
  network: StatsNetwork;
  now: Date;
}

export function computeImpactStats({ rows, chain, payoutDurationsSecs, network, now }: StatsInputs): ImpactStats {
  const counts = { total: rows.length, active: 0, settled: 0, ended: 0, unreadable: 0 };
  const byToken = new Map<string, { committed: bigint; settled: bigint; paid: bigint }>();

  for (const row of rows) {
    const live = chain.get(row.contract_id) ?? null;
    const token = byToken.get(row.token_address) ?? { committed: 0n, settled: 0n, paid: 0n };
    byToken.set(row.token_address, token);
    token.committed += BigInt(row.total_amount);
    if (!live) {
      // Counted in the total and committed volume (both fixed at initialize),
      // but never guessed into a status or a payment.
      counts.unreadable += 1;
      continue;
    }
    if (live.status === "Settled") {
      counts.settled += 1;
      token.settled += BigInt(row.total_amount);
    } else if (ENDED.has(live.status)) {
      counts.ended += 1;
    } else if (ACTIVE.has(live.status)) {
      counts.active += 1;
    } else {
      counts.unreadable += 1;
      continue;
    }
    token.paid += cooperativeAmount(live);
  }

  const volume = [...byToken.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([tokenAddress, v]) => ({
      token: tokenAddress,
      committed: v.committed.toString(),
      settled: v.settled.toString(),
      paidToCooperatives: v.paid.toString(),
    }));

  return {
    network,
    generatedAt: now.toISOString(),
    commitments: counts,
    volume,
    paymentsToMembers: null,
    payout: { medianSecs: median(payoutDurationsSecs), sampleSize: payoutDurationsSecs.length },
  };
}

/**
 * Serves the last computed stats until they are `ttlMs` old, then
 * recomputes once: concurrent requests during a recompute share it. A
 * failed recompute keeps serving the previous figures (with their own,
 * older `generatedAt`) if there are any, and is retried on the next request.
 */
export function createStatsCache(load: () => Promise<ImpactStats>, { ttlMs = STATS_TTL_MS, now = Date.now } = {}) {
  let cached: { stats: ImpactStats; at: number } | null = null;
  let inFlight: Promise<ImpactStats> | null = null;

  return async function get(): Promise<ImpactStats> {
    if (cached && now() - cached.at < ttlMs) return cached.stats;
    if (!inFlight) {
      inFlight = load()
        .then((stats) => {
          cached = { stats, at: now() };
          return stats;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    try {
      return await inFlight;
    } catch (err) {
      if (cached) return cached.stats;
      throw err;
    }
  };
}

/** Reads every commitment's live state with bounded concurrency, recording a failed read as null. */
export async function readChainStates(
  contractIds: readonly string[],
  read: (contractId: string) => Promise<Commitment>,
  concurrency = 4,
): Promise<Map<string, Commitment | null>> {
  const out = new Map<string, Commitment | null>();
  let next = 0;
  const worker = async () => {
    while (next < contractIds.length) {
      const id = contractIds[next++] as string;
      try {
        out.set(id, await read(id));
      } catch {
        out.set(id, null);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, contractIds.length) }, worker));
  return out;
}

/** Seconds from each non-backfilled delivery_confirmed to its settlement_complete (sms_events, migration 008). */
export const PAYOUT_DURATIONS_SQL = `
  SELECT EXTRACT(EPOCH FROM (s.created_at - d.created_at))::float8 AS secs
  FROM sms_events d
  JOIN sms_events s ON s.contract_id = d.contract_id
  WHERE d.event_key = 'delivery_confirmed'
    AND s.event_key = 'settlement_complete'
    AND NOT d.suppressed
    AND NOT s.suppressed
    AND s.created_at >= d.created_at
`;

export const STATS_COMMITMENTS_SQL = `SELECT contract_id, token_address, total_amount::text AS total_amount, status FROM commitments`;
