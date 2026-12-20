import { useState } from "react";
import { getPublicRulings, type PublicRuling } from "../arbiter";
import { AddressChip } from "./AddressChip";

/**
 * Public record of executed arbiter rulings for a commitment (issue #580).
 * Loaded on demand from GET /commitments/:contractId/rulings so viewing
 * a commitment's detail page doesn't make extra requests unless needed.
 */
export function PublicRulings({ contractId }: { contractId: string }) {
  const [rulings, setRulings] = useState<PublicRuling[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    setError(null);
    getPublicRulings(contractId)
      .then((res) => setRulings(Array.isArray(res?.rulings) ? res.rulings : []))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  };

  return (
    <section className="section-box" aria-label="Arbiter rulings">
      <div className="detail-header">
        <h3>Arbiter rulings</h3>
        <button type="button" className="refresh-button" onClick={load} disabled={loading}>
          {loading ? "Loading…" : rulings ? "Refresh rulings" : "View arbiter rulings"}
        </button>
      </div>
      {error && <div className="error-banner" role="alert">{error}</div>}
      {rulings && rulings.length === 0 && <p className="hint-text">No executed arbiter rulings on this commitment.</p>}
      {rulings && rulings.length > 0 && (
        <ul className="ruling-list">
          {rulings.map((r) => (
            <li key={r.id} className="ruling-card">
              <div className="detail-header">
                <strong>{r.outcome}</strong>
                {r.outcome === "SplitFunds" && (
                  <span> ({(r.cooperativeBps / 100).toFixed(2)}% cooperative)</span>
                )}
                <AddressChip address={r.arbiter} />
              </div>
              <p className="ruling-text">{r.text}</p>
              <p className="hint-text">
                Conflict declaration: {r.declaration.hasConflict ? "Conflict declared" : "No conflict"} —{" "}
                {r.declaration.statement}
              </p>
              {r.txHash && (
                <p className="hint-text">
                  Tx: <code>{r.txHash.slice(0, 12)}…</code>
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
