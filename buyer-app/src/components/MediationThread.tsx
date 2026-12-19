import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { CommitmentDetail, MediationEntry } from "../api";
import {
  acceptMediationOffer,
  getMediationThread,
  postMediationMessage,
  postMediationOffer,
  withdrawMediationOffer,
} from "../api";
import { bpsPercent, signAction, type MediationAction } from "../mediation";
import { signMessage } from "../wallet";

const POLL_MS = 15_000;

type Role = "buyer" | "cooperative" | "warehouse operator";

function roleOf(commitment: CommitmentDetail, address: string | null): Role | null {
  if (address === commitment.buyer) return "buyer";
  if (address === commitment.cooperative) return "cooperative";
  if (address === commitment.warehouse_operator) return "warehouse operator";
  return null;
}

export function describeOffer(e: Pick<MediationEntry, "offerType" | "cooperativeBps">): string {
  if (e.offerType === "resume") return "Resolve the dispute and carry on as before";
  const coop = e.cooperativeBps ?? 0;
  return `Split the remaining escrow: ${bpsPercent(coop)} to the cooperative, ${bpsPercent(10_000 - coop)} back to the buyer`;
}

const SYSTEM_TEXT: Record<string, string> = {
  offer_accepted: "Offer accepted. The resolution is staged above for each party to approve.",
  offer_withdrawn: "Offer withdrawn by its author.",
  offer_superseded: "Offer closed: another offer was accepted.",
};

/**
 * Structured mediation before formal arbitration (issue #582): a thread of
 * messages and settlement offers per dispute. Accepting an offer stages the
 * on-chain resolution (`resolve_dispute`, or `resolve_dispute_split` for a
 * split) as a multi-party proposal, which the dispute section's existing
 * approve/finalize steps then complete. Every write is signed in the
 * wallet, since the API has no sessions to know who is writing.
 */
export function MediationThread({
  commitment,
  contractId,
  walletAddress,
  onProposalStaged,
}: {
  commitment: CommitmentDetail;
  contractId: string;
  walletAddress: string;
  onProposalStaged: () => void;
}) {
  const id = useId();
  const [entries, setEntries] = useState<MediationEntry[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [offerType, setOfferType] = useState<"resume" | "split">("split");
  const [coopPercent, setCoopPercent] = useState("90");
  const [offerNote, setOfferNote] = useState("");
  const seq = useRef(0);
  const me = roleOf(commitment, walletAddress);

  const refresh = useCallback(() => {
    const mine = ++seq.current;
    getMediationThread(contractId)
      .then((t) => {
        if (mine !== seq.current) return;
        setEntries(t.entries);
        setLoadError(null);
      })
      .catch((err: unknown) => {
        if (mine === seq.current) setLoadError(err instanceof Error ? err.message : String(err));
      });
  }, [contractId]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  function run(action: MediationAction, send: (signed: { issuedAt: number; signature: string }) => Promise<unknown>, after?: () => void) {
    setBusy(true);
    setError(null);
    signAction(signMessage, contractId, walletAddress, action)
      .then(send)
      .then(() => {
        after?.();
        refresh();
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  function sendMessage(e: React.FormEvent) {
    e.preventDefault();
    const body = message.trim();
    if (!body) return;
    run({ action: "message", body }, (s) => postMediationMessage(contractId, walletAddress, body, s), () => setMessage(""));
  }

  const percent = Number(coopPercent);
  const percentValid = coopPercent.trim() !== "" && Number.isFinite(percent) && percent >= 0 && percent <= 100 && Math.round(percent * 100) === percent * 100;

  function makeOffer(e: React.FormEvent) {
    e.preventDefault();
    const body = offerNote.trim();
    if (!body || (offerType === "split" && !percentValid)) return;
    const cooperativeBps = offerType === "split" ? Math.round(percent * 100) : null;
    run(
      { action: "offer", offerType, cooperativeBps, body },
      (s) => postMediationOffer(contractId, walletAddress, { offerType, cooperativeBps, body }, s),
      () => setOfferNote(""),
    );
  }

  // Mirrors the API's rule: another party, and one the staged call needs.
  const canAccept = (o: MediationEntry) =>
    o.status === "open" &&
    o.author !== walletAddress &&
    (o.offerType === "resume" || walletAddress === commitment.buyer || walletAddress === commitment.cooperative);

  return (
    <section className="mediation" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`}>Mediation</h3>
      <p className="mediation-note">
        Most disputes settle by talking. Messages and offers here are signed with your wallet, so each party can tell who
        wrote what. Accepting an offer stages the resolution for every party to approve on-chain.
      </p>
      {loadError && <p className="mediation-note" role="status">Couldn't load the thread: {loadError}</p>}
      {error && <div className="error-banner" role="alert">{error}</div>}

      {entries.length === 0 && !loadError ? (
        <p className="mediation-note">No messages yet.</p>
      ) : (
        <ol className="mediation-thread" aria-label="Mediation thread">
          {entries.map((e) => (
            <li key={e.id} className={`mediation-entry mediation-${e.kind}`}>
              {e.kind === "system" ? (
                <p>{SYSTEM_TEXT[e.body] ?? e.body}</p>
              ) : (
                <>
                  <p className="mediation-meta">
                    {roleOf(commitment, e.author) ?? "unknown party"}
                    {e.author === walletAddress ? " (you)" : ""} ·{" "}
                    <time dateTime={e.createdAt}>{new Date(e.createdAt).toLocaleString()}</time>
                  </p>
                  {e.kind === "offer" && (
                    <p className="mediation-offer">
                      <strong>Offer:</strong> {describeOffer(e)}
                      {e.status !== "open" && <span className="mediation-status"> ({e.status})</span>}
                    </p>
                  )}
                  <p className="mediation-body">{e.body}</p>
                  {e.kind === "offer" && canAccept(e) && (
                    <button
                      type="button"
                      className="action-button secondary"
                      disabled={busy}
                      onClick={() =>
                        run(
                          { action: "accept", offerId: e.id },
                          (s) => acceptMediationOffer(contractId, e.id, walletAddress, s),
                          onProposalStaged,
                        )
                      }
                    >
                      Accept offer
                    </button>
                  )}
                  {e.kind === "offer" && e.status === "open" && e.author === walletAddress && (
                    <button
                      type="button"
                      className="action-button secondary"
                      disabled={busy}
                      onClick={() =>
                        run({ action: "withdraw", offerId: e.id }, (s) => withdrawMediationOffer(contractId, e.id, walletAddress, s))
                      }
                    >
                      Withdraw offer
                    </button>
                  )}
                </>
              )}
            </li>
          ))}
        </ol>
      )}

      {me && (
        <>
          <form className="mediation-form" onSubmit={sendMessage}>
            <label htmlFor={`${id}-message`}>Message</label>
            <textarea id={`${id}-message`} value={message} maxLength={2000} onChange={(e) => setMessage(e.target.value)} />
            <button type="submit" className="action-button secondary" disabled={busy || !message.trim()}>
              Sign and send
            </button>
          </form>

          <form className="mediation-form" onSubmit={makeOffer}>
            <fieldset>
              <legend>Make a settlement offer</legend>
              <label>
                <input type="radio" name={`${id}-type`} checked={offerType === "split"} onChange={() => setOfferType("split")} />{" "}
                Split the remaining escrow
              </label>
              <label>
                <input type="radio" name={`${id}-type`} checked={offerType === "resume"} onChange={() => setOfferType("resume")} />{" "}
                Resolve and carry on as before
              </label>
              {offerType === "split" && (
                <>
                  <label htmlFor={`${id}-pct`}>Cooperative's share (%)</label>
                  <input
                    id={`${id}-pct`}
                    inputMode="decimal"
                    value={coopPercent}
                    aria-invalid={!percentValid}
                    aria-describedby={`${id}-pct-hint`}
                    onChange={(e) => setCoopPercent(e.target.value)}
                  />
                  <p id={`${id}-pct-hint`} className="mediation-note">
                    {percentValid
                      ? describeOffer({ offerType: "split", cooperativeBps: Math.round(percent * 100) })
                      : "Enter 0 to 100, at most two decimals."}
                  </p>
                </>
              )}
              <label htmlFor={`${id}-note`}>What you're proposing, in words</label>
              <textarea
                id={`${id}-note`}
                value={offerNote}
                maxLength={2000}
                placeholder="e.g. Accept grade B at 92%"
                onChange={(e) => setOfferNote(e.target.value)}
              />
              <button
                type="submit"
                className="action-button secondary"
                disabled={busy || !offerNote.trim() || (offerType === "split" && !percentValid)}
              >
                Sign and make offer
              </button>
            </fieldset>
          </form>
        </>
      )}
    </section>
  );
}
