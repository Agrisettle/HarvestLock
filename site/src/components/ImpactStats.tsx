import { Reveal } from "./Reveal";
import { useImpactStats, type ImpactStats as Stats, type ImpactStatsState } from "../hooks/useImpactStats";
import { METHOD_URL, formatAmount, formatDuration } from "../impactFormat";
import "./ImpactStats.css";

const shortToken = (address: string) => (address.length > 12 ? `${address.slice(0, 4)}…${address.slice(-4)}` : address);

function Figure({ label, value, method }: { label: string; value: string; method: string }) {
  return (
    <div className="impact-figure">
      <dt>{label}</dt>
      <dd>
        <span className="impact-value">{value}</span>
        <a className="impact-method" href={`${METHOD_URL}#${method}`} target="_blank" rel="noreferrer noopener">
          How this is counted<span className="sr-only"> ({label}, opens in a new tab)</span>
        </a>
      </dd>
    </div>
  );
}

function NetworkStats({ title, state, notLaunched }: { title: string; state: ImpactStatsState; notLaunched: string }) {
  return (
    <div className="impact-col">
      <h3 className="impact-col-title">{title}</h3>
      {state.kind === "unconfigured" && <p className="impact-note">{notLaunched}</p>}
      {state.kind === "loading" && <p className="impact-note">Loading figures…</p>}
      {state.kind === "unavailable" && <p className="impact-note">Figures are unavailable right now.</p>}
      {state.kind === "ready" && <ReadyStats stats={state.stats} />}
    </div>
  );
}

function ReadyStats({ stats }: { stats: Stats }) {
  const { commitments, volume, payout } = stats;
  const updated = new Date(stats.generatedAt).toLocaleString("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
  return (
    <>
      <dl className="impact-figures">
        <Figure
          label="Commitments"
          value={`${commitments.total} (${commitments.active} active, ${commitments.settled} settled, ${commitments.ended} ended)`}
          method="commitments"
        />
        {volume.length === 0 && <Figure label="Volume committed" value="None yet" method="volume-committed" />}
        {volume.map((v) => (
          <Figure
            key={`committed-${v.token}`}
            label={`Volume committed, token ${shortToken(v.token)}`}
            value={formatAmount(v.committed)}
            method="volume-committed"
          />
        ))}
        {volume.map((v) => (
          <Figure
            key={`paid-${v.token}`}
            label={`Paid to cooperatives, token ${shortToken(v.token)}`}
            value={formatAmount(v.paidToCooperatives)}
            method="paid-to-cooperatives"
          />
        ))}
        <Figure label="Paid to member farmers" value="Not tracked yet" method="paid-to-members" />
        <Figure
          label="Median time from delivery to payout"
          value={
            payout.medianSecs === null
              ? "No settled deliveries yet"
              : `${formatDuration(payout.medianSecs)} (${payout.sampleSize} ${payout.sampleSize === 1 ? "payout" : "payouts"})`
          }
          method="median-time-to-payout"
        />
      </dl>
      <p className="impact-note">
        Updated {updated} UTC. Recomputed daily from on-chain state
        {commitments.unreadable > 0 ? `; ${commitments.unreadable} couldn't be read this time and aren't counted by status` : ""}.
      </p>
    </>
  );
}

/**
 * Public impact statistics (issue #577): live, chain-derived totals, one
 * column per network so testnet figures are never read as mainnet's. Each
 * figure links to its method in docs/impact-stats.md. Renders nothing
 * until a testnet API is configured (`VITE_API_URL`), same as the status
 * badge; mainnet reads `VITE_MAINNET_API_URL` once there is one.
 */
export function ImpactStats() {
  const testnet = useImpactStats(import.meta.env.VITE_API_URL, "testnet");
  const mainnet = useImpactStats(import.meta.env.VITE_MAINNET_API_URL, "mainnet");
  if (testnet.kind === "unconfigured" && mainnet.kind === "unconfigured") return null;

  return (
    <section id="impact" aria-labelledby="impact-heading">
      <div className="wrap">
        <Reveal as="div" className="section-head">
          <div className="eyebrow">By the numbers</div>
          <h2 id="impact-heading">Impact, read from the chain.</h2>
          <p className="lede">
            Every figure is computed from the commitments' own on-chain state, not typed in. Testnet activity is
            test money, and is kept apart from mainnet.
          </p>
        </Reveal>
        <div className="impact-grid">
          <NetworkStats title="Testnet" state={testnet} notLaunched="No testnet API is configured for this site." />
          <NetworkStats title="Mainnet" state={mainnet} notLaunched="Not launched yet: no real money has moved." />
        </div>
      </div>
    </section>
  );
}
