import { useEffect, useState } from "react";
import {
  Contract,
  TransactionBuilder,
  BASE_FEE,
  Account,
  Keypair,
  scValToNative,
  rpc,
} from "@stellar/stellar-sdk";
import "./CommitmentPortal.css";

const RPC_URL = import.meta.env.VITE_RPC_URL ?? "https://soroban-testnet.stellar.org";
const NETWORK_PASSPHRASE =
  import.meta.env.VITE_STELLAR_NETWORK_PASSPHRASE ?? "Test SDF Network ; September 2015";
const EXPLORER_BASE = "https://stellar.expert/explorer/testnet";

// A Soroban read is always done by *simulating* a contract invocation,
// never submitting it -- simulation needs a source account purely for
// fee/sequence-number context, but nothing here is ever signed or sent
// to the network (api/src/stellar/client.ts's simulateRead doc comment
// explains the same thing for the API's own reads). Because nothing is
// signed, this reader key doesn't need a secret, doesn't need to be
// funded, and doesn't even need to exist on-chain -- any syntactically
// valid G... address works. Fixed here (not randomly generated per page
// load) only so repeat page loads are trivially cacheable/debuggable;
// it has no special privilege and reads nothing itself.
const READER_PUBLIC_KEY = Keypair.random().publicKey();

export interface CommitmentView {
  status: string;
  buyer: string;
  cooperative: string;
  warehouse_operator: string;
  total_amount: string;
  created_at: string;
  delivery_deadline: string;
  advance1_bps: number;
  advance2_bps: number;
  settlement_bps: number;
  advance1_claimed: boolean;
  advance2_claimed: boolean;
  remainder_funded: boolean;
}

export interface TimelineEvent {
  label: string;
  timestamp: string | null;
  explorerUrl: string | null;
}

function buildTimeline(view: CommitmentView, contractId: string): TimelineEvent[] {
  const events: TimelineEvent[] = [
    { label: "Created", timestamp: view.created_at, explorerUrl: `${EXPLORER_BASE}/contract/${contractId}` },
  ];
  if (view.advance1_claimed) {
    events.push({ label: "Advance 1 claimed", timestamp: null, explorerUrl: null });
  }
  if (view.advance2_claimed) {
    events.push({ label: "Advance 2 claimed", timestamp: null, explorerUrl: null });
  }
  if (view.remainder_funded) {
    events.push({ label: "Remainder funded", timestamp: null, explorerUrl: null });
  }
  if (view.status === "Settled" || view.status === "Released") {
    events.push({ label: "Settled", timestamp: null, explorerUrl: null });
  }
  if (view.status === "Disputed") {
    events.push({ label: "Disputed", timestamp: null, explorerUrl: null });
  }
  if (view.status === "Cancelled") {
    events.push({ label: "Cancelled", timestamp: null, explorerUrl: null });
  }
  return events;
}

function shortenAddress(address: string): string {
  if (address.length <= 12) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function unwrapStatus(value: unknown): string {
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === "string") {
    return value[0];
  }
  if (typeof value === "string") return value;
  throw new Error(`expected a Status enum value, got: ${JSON.stringify(value)}`);
}

/**
 * Reads a commitment directly from the chain via Soroban RPC simulation
 * — no API involved. Mirrors api/src/stellar/client.ts's getCommitment,
 * independently, on purpose: this page's whole point (#567) is that it
 * must still work with the API down, so it must not depend on anything
 * the API's own process provides.
 */
async function fetchFromRpc(contractId: string): Promise<CommitmentView> {
  const server = new rpc.Server(RPC_URL);
  const account = new Account(READER_PUBLIC_KEY, "0");
  const contract = new Contract(contractId);

  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(contract.call("get_commitment"))
    .setTimeout(30)
    .build();

  const sim = await server.simulateTransaction(tx);

  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Could not read commitment ${contractId} from chain: ${sim.error}`);
  }
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error(`Could not read commitment ${contractId} from chain: simulation produced no result`);
  }

  const result = scValToNative(sim.result.retval) as Record<string, unknown>;

  return {
    status: unwrapStatus(result.status),
    buyer: result.buyer as string,
    cooperative: result.cooperative as string,
    warehouse_operator: result.warehouse_operator as string,
    total_amount: String(result.total_amount),
    created_at: String(result.created_at),
    delivery_deadline: String(result.delivery_deadline),
    advance1_bps: Number(result.advance1_bps),
    advance2_bps: Number(result.advance2_bps),
    settlement_bps: Number(result.settlement_bps),
    advance1_claimed: Boolean(result.advance1_claimed),
    advance2_claimed: Boolean(result.advance2_claimed),
    remainder_funded: Boolean(result.remainder_funded),
  };
}

export interface CommitmentPortalProps {
  contractId: string;
  fetchCommitment?: (contractId: string) => Promise<CommitmentView>;
}

export function CommitmentPortal({ contractId, fetchCommitment }: CommitmentPortalProps) {
  const [view, setView] = useState<CommitmentView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    const doFetch = fetchCommitment ?? fetchFromRpc;
    doFetch(contractId)
      .then((data) => {
        if (!cancelled) setView(data);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load commitment");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [contractId, fetchCommitment]);

  if (loading) {
    return (
      <div className="portal" role="status" aria-label="Loading commitment">
        <p>Loading commitment…</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="portal portal--error" role="alert">
        <h1>Commitment not found</h1>
        <p>{error}</p>
      </div>
    );
  }

  if (!view) return null;

  const timeline = buildTimeline(view, contractId);

  return (
    <article className="portal" aria-labelledby="portal-heading">
      <h1 id="portal-heading">Commitment {shortenAddress(contractId)}</h1>

      <dl className="portal-terms">
        <div className="portal-term">
          <dt>Status</dt>
          <dd>
            <span className={`portal-status portal-status--${view.status.toLowerCase()}`}>
              {view.status}
            </span>
          </dd>
        </div>
        <div className="portal-term">
          <dt>Buyer</dt>
          <dd>
            <a href={`${EXPLORER_BASE}/account/${view.buyer}`} target="_blank" rel="noreferrer">
              {shortenAddress(view.buyer)}
            </a>
          </dd>
        </div>
        <div className="portal-term">
          <dt>Cooperative</dt>
          <dd>
            <a href={`${EXPLORER_BASE}/account/${view.cooperative}`} target="_blank" rel="noreferrer">
              {shortenAddress(view.cooperative)}
            </a>
          </dd>
        </div>
        <div className="portal-term">
          <dt>Total amount</dt>
          <dd>{view.total_amount} stroops</dd>
        </div>
        <div className="portal-term">
          <dt>Created</dt>
          <dd>{new Date(Number(view.created_at) * 1000).toISOString().split("T")[0]}</dd>
        </div>
      </dl>

      <section aria-labelledby="timeline-heading">
        <h2 id="timeline-heading">Timeline</h2>
        <ol className="portal-timeline" role="list">
          {timeline.map((event, i) => (
            <li key={i} className="portal-timeline-event">
              <span className="portal-timeline-label">{event.label}</span>
              {event.explorerUrl && (
                <a href={event.explorerUrl} target="_blank" rel="noreferrer" aria-label={`View ${event.label} on explorer`}>
                  ↗
                </a>
              )}
            </li>
          ))}
        </ol>
      </section>
    </article>
  );
}
