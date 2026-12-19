import { useCallback, useState } from "react";
import {
  buildAcceptArbitrationTx,
  declarationMessage,
  listArbiterDisputes,
  queueSessionMessage,
  recordRulingExecution,
  rulingMessage,
  submitArbiterDeclaration,
  submitArbiterRuling,
  type ArbiterDispute,
  type RulingMethod,
  type RulingOutcome,
} from "../arbiter";
import { assertSubmitted, submitTx, waitForTransaction, type CommitmentDetail } from "../api";
import { signMessage, signTransactionXdr } from "../wallet";
import { AddressChip } from "./AddressChip";
import { EvidenceTimeline } from "./EvidenceTimeline";

/**
 * Arbiter workspace (issue #580):
 * 1. Sign a 10-minute session to load assigned Disputed commitments.
 * 2. Review the shared EvidenceTimeline for the selected dispute.
 * 3. Declare (no) conflict of interest for the current dispute.
 * 4. Accept fee-funded arbitration (if applicable) and sign + submit a ruling.
 */
export function ArbiterConsole({ walletAddress }: { walletAddress: string | null }) {
  const [disputes, setDisputes] = useState<ArbiterDispute[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [hasConflict, setHasConflict] = useState(false);
  const [statement, setStatement] = useState("");
  const [declaring, setDeclaring] = useState(false);

  const [accepting, setAccepting] = useState(false);

  const [method, setMethod] = useState<RulingMethod>("arbiter_rule");
  const [outcome, setOutcome] = useState<RulingOutcome>("Resume");
  const [cooperativePct, setCooperativePct] = useState("50");
  const [rulingText, setRulingText] = useState("");
  const [rulingBusy, setRulingBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const loadQueue = useCallback(async () => {
    if (!walletAddress) return;
    setLoading(true);
    setError(null);
    try {
      const ts = String(Date.now());
      const sig = await signMessage(queueSessionMessage(walletAddress, ts), walletAddress);
      const res = await listArbiterDisputes(walletAddress, ts, sig);
      setDisputes(res.disputes);
      setSelectedId((prev) =>
        prev && res.disputes.some((d) => d.contractId === prev) ? prev : (res.disputes[0]?.contractId ?? null),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [walletAddress]);

  const selected = disputes?.find((d) => d.contractId === selectedId) ?? null;

  const selectDispute = (d: ArbiterDispute) => {
    setSelectedId(d.contractId);
    setError(null);
    setStatusMessage(null);
    if (d.actions.ruleSplit && !d.actions.rule) {
      setMethod("arbiter_rule_split");
      setOutcome("SplitFunds");
    } else {
      setMethod("arbiter_rule");
      const first = d.actions.rule?.outcomes[0] ?? "Resume";
      setOutcome(first);
    }
  };

  const handleDeclare = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!walletAddress || !selected) return;
    setDeclaring(true);
    setError(null);
    setStatusMessage(null);
    try {
      const issuedAt = Math.floor(Date.now() / 1000);
      const trimmed = statement.trim();
      const msg = await declarationMessage(selected.contractId, issuedAt, { hasConflict, statement: trimmed });
      const signature = await signMessage(msg, walletAddress);
      await submitArbiterDeclaration(selected.contractId, {
        arbiterPublicKey: walletAddress,
        hasConflict,
        statement: trimmed,
        issuedAt,
        signature,
      });
      setStatement("");
      setStatusMessage("Conflict-of-interest declaration recorded.");
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeclaring(false);
    }
  };

  const handleAccept = async () => {
    if (!walletAddress || !selected) return;
    setAccepting(true);
    setError(null);
    setStatusMessage(null);
    try {
      const { xdr } = await buildAcceptArbitrationTx(selected.contractId, walletAddress);
      const signed = await signTransactionXdr(xdr, walletAddress);
      const res = await submitTx(signed);
      assertSubmitted(res);
      await waitForTransaction(res.hash);
      setStatusMessage("Arbitration accepted on chain.");
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setAccepting(false);
    }
  };

  const handleRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!walletAddress || !selected) return;
    setRulingBusy(true);
    setError(null);
    setStatusMessage(null);
    try {
      const effectiveOutcome: RulingOutcome = method === "arbiter_rule_split" ? "SplitFunds" : outcome;
      const cooperativeBps =
        effectiveOutcome === "SplitFunds" ? Math.round(Number(cooperativePct) * 100) : 0;
      const issuedAt = Math.floor(Date.now() / 1000);
      const trimmed = rulingText.trim();
      const msg = await rulingMessage(selected.contractId, issuedAt, {
        method,
        outcome: effectiveOutcome,
        cooperativeBps,
        text: trimmed,
      });
      const signature = await signMessage(msg, walletAddress);
      const { ruling, xdr } = await submitArbiterRuling(selected.contractId, {
        arbiterPublicKey: walletAddress,
        method,
        outcome: effectiveOutcome,
        cooperativeBps,
        text: trimmed,
        issuedAt,
        signature,
      });
      const signedXdr = await signTransactionXdr(xdr, walletAddress);
      const sub = await submitTx(signedXdr);
      assertSubmitted(sub);
      await waitForTransaction(sub.hash);
      await recordRulingExecution(selected.contractId, ruling.id, sub.hash);
      setRulingText("");
      setStatusMessage("Ruling signed, submitted on chain, and published.");
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRulingBusy(false);
    }
  };

  if (!walletAddress) {
    return (
      <section className="card" aria-label="Arbiter console">
        <h2>Arbiter console</h2>
        <p className="empty-state">Connect your arbiter wallet to load disputes assigned to you.</p>
      </section>
    );
  }

  return (
    <section className="card" aria-label="Arbiter console">
      <div className="detail-header">
        <h2>Arbiter console</h2>
        <button type="button" className="refresh-button" onClick={loadQueue} disabled={loading}>
          {loading ? "Loading…" : disputes ? "Refresh queue" : "Load assigned disputes"}
        </button>
      </div>

      {error && <div className="error-banner" role="alert">{error}</div>}
      {statusMessage && <div className="pending-summary" role="status">{statusMessage}</div>}

      {disputes === null ? (
        <p className="hint-text">Sign a 10-minute session to view disputes where your wallet is named as arbiter.</p>
      ) : disputes.length === 0 ? (
        <p className="empty-state">No open disputes are assigned to this arbiter.</p>
      ) : (
        <div className="arbiter-layout">
          <ul className="commitment-list" aria-label="Assigned disputes">
            {disputes.map((d) => (
              <li key={d.contractId}>
                <button
                  type="button"
                  className={d.contractId === selectedId ? "action-button" : "refresh-button"}
                  onClick={() => selectDispute(d)}
                >
                  {d.contractId.slice(0, 8)}… — {d.reason ?? "Dispute"}
                </button>
              </li>
            ))}
          </ul>

          {selected && (
            <div className="arbiter-detail">
              <div className="detail-header">
                <h3>Dispute</h3>
                <AddressChip address={selected.contractId} />
              </div>
              <p className="hint-text">
                Reason: {selected.reason ?? "Unspecified"}
                {selected.arbitration ? ` · Phase: ${selected.arbitration.phase}` : ""}
              </p>

              <EvidenceTimeline
                commitment={{
                  buyer: selected.buyer,
                  cooperative: selected.cooperative,
                  warehouse_operator: selected.warehouseOperator,
                  status: "Disputed",
                } as CommitmentDetail}
                contractId={selected.contractId}
                walletAddress={walletAddress}
              />

              <section className="section-box" aria-label="Conflict of interest declaration">
                <h4>Conflict-of-interest declaration</h4>
                {selected.declaration && (
                  <p className="hint-text">
                    Current declaration: {selected.declaration.hasConflict ? "Conflict declared (recuse)" : "No conflict"} —{" "}
                    {selected.declaration.statement}
                  </p>
                )}
                <form onSubmit={handleDeclare}>
                  <label>
                    <input
                      type="checkbox"
                      checked={hasConflict}
                      onChange={(e) => setHasConflict(e.target.checked)}
                    />{" "}
                    I have a conflict of interest with one of the parties
                  </label>
                  <label htmlFor="arbiter-conflict-statement">Statement</label>
                  <textarea
                    id="arbiter-conflict-statement"
                    value={statement}
                    onChange={(e) => setStatement(e.target.value)}
                    placeholder="Confirm you know none of the parties, or describe the conflict."
                    required
                  />
                  <button type="submit" className="action-button" disabled={declaring || !statement.trim()}>
                    {declaring ? "Signing…" : "Sign declaration"}
                  </button>
                </form>
              </section>

              {selected.declaration && !selected.declaration.hasConflict && (
                <section className="section-box" aria-label="Arbiter ruling">
                  <h4>Ruling</h4>
                  {selected.actions.accept?.open && (
                    <button type="button" className="action-button" onClick={handleAccept} disabled={accepting}>
                      {accepting ? "Accepting…" : "Accept arbitration"}
                    </button>
                  )}

                  {(selected.actions.rule?.open || selected.actions.ruleSplit?.open) && (
                    <form onSubmit={handleRule}>
                      {selected.actions.rule?.open && (
                        <>
                          <label htmlFor="arbiter-outcome">Outcome</label>
                          <select
                            id="arbiter-outcome"
                            value={outcome}
                            onChange={(e) => {
                              setMethod("arbiter_rule");
                              setOutcome(e.target.value as RulingOutcome);
                            }}
                          >
                            {selected.actions.rule.outcomes.map((o) => (
                              <option key={o} value={o}>
                                {o}
                              </option>
                            ))}
                          </select>
                        </>
                      )}

                      {(method === "arbiter_rule_split" || outcome === "SplitFunds") && (
                        <>
                          <label htmlFor="arbiter-split-pct">Cooperative share (%)</label>
                          <input
                            id="arbiter-split-pct"
                            type="number"
                            min={0}
                            max={100}
                            step={0.01}
                            value={cooperativePct}
                            onChange={(e) => setCooperativePct(e.target.value)}
                          />
                        </>
                      )}

                      <label htmlFor="arbiter-ruling-text">Ruling reasons</label>
                      <textarea
                        id="arbiter-ruling-text"
                        value={rulingText}
                        onChange={(e) => setRulingText(e.target.value)}
                        placeholder="Explain the evidence and reasoning for this ruling."
                        required
                      />
                      <button type="submit" className="action-button" disabled={rulingBusy || !rulingText.trim()}>
                        {rulingBusy ? "Signing & submitting…" : "Sign & submit ruling"}
                      </button>
                    </form>
                  )}
                </section>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
