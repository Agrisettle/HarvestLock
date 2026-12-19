import { useCallback, useId, useRef, useState } from "react";
import type { CommitmentDetail } from "../api";
import {
  MAX_FILE_BYTES,
  downloadEvidenceFile,
  getDisputeTimeline,
  openReadSession,
  sessionFresh,
  submitEvidence,
  type EvidenceContent,
  type EvidenceKind,
  type ReadSession,
  type Timeline,
  type TimelineItem,
} from "../evidence";
import { signMessage } from "../wallet";

const EVENT_TEXT: Record<string, string> = {
  advance_released: "Advance released",
  checkpoint_marked: "Checkpoint passed",
  delivery_confirmed: "Delivery confirmed",
  dispute_flagged: "Dispute flagged",
  dispute_resolved: "Dispute resolved",
  settlement_complete: "Settled",
  delivery_slot_booked: "Delivery slot booked",
  delivery_slot_cancelled: "Delivery slot cancelled",
  lot_regraded: "Lot regraded",
  message: "Mediation message",
  offer: "Settlement offer",
  offer_accepted: "Offer accepted",
  offer_withdrawn: "Offer withdrawn",
  offer_superseded: "Offer closed",
  note: "Note",
  reading: "Reading",
  file: "File",
};

const SOURCE_TEXT: Record<TimelineItem["source"], string> = {
  chain: "On-chain",
  intake: "Warehouse intake",
  mediation: "Mediation",
  evidence: "Evidence",
};

export function roleOf(commitment: CommitmentDetail, address: string | null): string | null {
  if (!address) return null;
  if (address === commitment.buyer) return "buyer";
  if (address === commitment.cooperative) return "cooperative";
  if (address === commitment.warehouse_operator) return "warehouse operator";
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

/** One line of what an item says, beyond its type. */
export function describeItem(item: TimelineItem): string | null {
  const d = item.detail;
  if (item.source === "intake" && item.type === "lot_regraded") {
    return `Lot ${String(d.lotId)}: grade ${String(d.previousGrade)} → ${String(d.newGrade)} (${String(d.reason)})`;
  }
  if (item.source === "intake") return `${String(d.quantityKg)} kg on ${String(d.day)} at ${String(d.slotTime)}, ${String(d.warehouseId)}`;
  if (item.source === "mediation" && typeof d.body === "string") return d.body;
  if (item.source === "evidence") {
    if (item.type === "reading") {
      const r = d.reading as { label: string; value: string; unit: string | null };
      return `${r.label}: ${r.value}${r.unit ? ` ${r.unit}` : ""}${d.note ? ` (${String(d.note)})` : ""}`;
    }
    if (item.type === "file") {
      const f = d.file as { name: string; sizeBytes: number };
      return `${f.name} (${Math.max(1, Math.round(f.sizeBytes / 1024))} KB)`;
    }
    return typeof d.note === "string" ? d.note : null;
  }
  return null;
}

/**
 * The shared dispute timeline (issue #579): chain events, warehouse intake,
 * the mediation thread and each party's evidence, in one list. Reading it
 * takes a wallet signature (valid ten minutes), because evidence can carry
 * photos and names: only the parties and the arbiter see it. Evidence is
 * never edited; a party corrects its own entry by superseding it, and both
 * stay on the timeline.
 */
export function EvidenceTimeline({ commitment, contractId, walletAddress }: { commitment: CommitmentDetail; contractId: string; walletAddress: string }) {
  const id = useId();
  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [kind, setKind] = useState<EvidenceKind>("note");
  const [note, setNote] = useState("");
  const [label, setLabel] = useState("");
  const [value, setValue] = useState("");
  const [unit, setUnit] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [correcting, setCorrecting] = useState<TimelineItem | null>(null);
  const session = useRef<ReadSession | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const withSession = useCallback(async () => {
    if (!sessionFresh(session.current) || session.current.address !== walletAddress) {
      session.current = await openReadSession(signMessage, contractId, walletAddress);
    }
    return session.current;
  }, [contractId, walletAddress]);

  const load = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      setTimeline(await getDisputeTimeline(contractId, await withSession()));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [contractId, withSession]);

  async function download(item: TimelineItem) {
    setError(null);
    try {
      const blob = await downloadEvidenceFile(contractId, item.id, await withSession());
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = (item.detail.file as { name: string }).name;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const valueValid = /^-?[0-9]{1,12}(\.[0-9]{1,6})?$/.test(value.trim());
  const fileValid = file !== null && file.size > 0 && file.size <= MAX_FILE_BYTES;
  const canSubmit =
    !busy && (kind === "note" ? note.trim() !== "" : kind === "reading" ? label.trim() !== "" && valueValid : fileValid);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      let content: EvidenceContent;
      if (kind === "note") content = { kind, note: note.trim() };
      else if (kind === "reading") content = { kind, label: label.trim(), value: value.trim(), unit: unit.trim() || null, note: note.trim() || null };
      else {
        const f = file!;
        content = { kind, fileName: f.name, mediaType: f.type || "application/octet-stream", bytes: new Uint8Array(await f.arrayBuffer()) };
      }
      await submitEvidence(signMessage, contractId, walletAddress, content, correcting?.id ?? null);
      setNote("");
      setLabel("");
      setValue("");
      setUnit("");
      setFile(null);
      if (fileInput.current) fileInput.current.value = "";
      setCorrecting(null);
      setTimeline(await getDisputeTimeline(contractId, await withSession()));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function startCorrection(item: TimelineItem) {
    setCorrecting(item);
    setKind(item.type as EvidenceKind);
  }

  const isParty = [commitment.buyer, commitment.cooperative, commitment.warehouse_operator].includes(walletAddress);
  const time = (iso: string) => new Date(iso).toLocaleString();

  return (
    <section className="evidence" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`}>Dispute timeline</h3>
      <p className="evidence-note">
        Everything on record for this commitment, from every side: on-chain events, warehouse intake, mediation and each
        party's evidence. Opening it asks your wallet to sign, which proves you're a party; only the parties and the arbiter
        can read it. Evidence can't be edited once submitted, only corrected by a newer entry.
      </p>
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      <button type="button" className="action-button secondary" disabled={busy} onClick={() => void load()}>
        {timeline ? "Refresh timeline" : "Sign and open the timeline"}
      </button>

      {timeline && (
        <>
          {timeline.items.length === 0 ? (
            <p className="evidence-note">Nothing on record yet.</p>
          ) : (
            <ol className="evidence-timeline" aria-label="Dispute timeline">
              {timeline.items.map((item) => {
                const detail = describeItem(item);
                const superseded = item.source === "evidence" && item.detail.supersededBy;
                const own = item.source === "evidence" && item.actor === walletAddress;
                return (
                  <li key={`${item.source}-${item.id}`} className={`evidence-item evidence-${item.source}${superseded ? " evidence-superseded" : ""}`}>
                    <p className="evidence-meta">
                      {SOURCE_TEXT[item.source]} · {time(item.at)}
                      {item.actor && ` · ${roleOf(commitment, item.actor)}${item.actor === walletAddress ? " (you)" : ""}`}
                    </p>
                    <p>
                      <strong>{EVENT_TEXT[item.type] ?? item.type}</strong>
                      {detail && ` — ${detail}`}
                    </p>
                    {item.source === "evidence" && (
                      <p className="evidence-hash">
                        SHA-256 <code title={String(item.detail.contentSha256)}>{String(item.detail.contentSha256).slice(0, 16)}…</code>
                        {item.detail.supersedes ? " · corrects an earlier entry" : ""}
                        {superseded ? " · superseded by a later entry" : ""}
                      </p>
                    )}
                    {item.source === "evidence" && item.type === "file" && (
                      <button type="button" className="action-button secondary" onClick={() => void download(item)}>
                        Download file
                      </button>
                    )}
                    {own && !superseded && timeline.disputed && (
                      <button type="button" className="action-button secondary" disabled={busy} onClick={() => startCorrection(item)}>
                        Correct this entry
                      </button>
                    )}
                  </li>
                );
              })}
            </ol>
          )}

          {timeline.disputed && isParty && (
            <form className="evidence-form" onSubmit={(e) => void submit(e)}>
              <fieldset>
                <legend>{correcting ? `Correct your entry from ${time(correcting.at)}` : "Add evidence"}</legend>
                {correcting && (
                  <p className="evidence-note">
                    The original stays on the timeline, marked as superseded.{" "}
                    <button type="button" className="link-button" onClick={() => setCorrecting(null)}>
                      Cancel correction
                    </button>
                  </p>
                )}
                {(["note", "reading", "file"] as const).map((k) => (
                  <label key={k}>
                    <input type="radio" name={`${id}-kind`} checked={kind === k} onChange={() => setKind(k)} /> {EVENT_TEXT[k]}
                  </label>
                ))}
                {kind === "reading" && (
                  <>
                    <label htmlFor={`${id}-label`}>What was measured</label>
                    <input id={`${id}-label`} value={label} maxLength={80} placeholder="e.g. moisture" onChange={(e) => setLabel(e.target.value)} />
                    <label htmlFor={`${id}-value`}>Value</label>
                    <input
                      id={`${id}-value`}
                      inputMode="decimal"
                      value={value}
                      aria-invalid={value !== "" && !valueValid}
                      onChange={(e) => setValue(e.target.value)}
                    />
                    <label htmlFor={`${id}-unit`}>Unit (optional)</label>
                    <input id={`${id}-unit`} value={unit} maxLength={20} placeholder="e.g. %" onChange={(e) => setUnit(e.target.value)} />
                  </>
                )}
                {kind === "file" && (
                  <>
                    <label htmlFor={`${id}-file`}>Photo or document (at most 2 MB)</label>
                    <input
                      id={`${id}-file`}
                      ref={fileInput}
                      type="file"
                      aria-describedby={`${id}-file-hint`}
                      onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                    />
                    <p id={`${id}-file-hint`} className="evidence-note">
                      {file && file.size > MAX_FILE_BYTES
                        ? "That file is over 2 MB."
                        : "Its SHA-256 is signed with your wallet, so anyone holding the original can check it."}
                    </p>
                  </>
                )}
                {kind !== "file" && (
                  <>
                    <label htmlFor={`${id}-note`}>{kind === "note" ? "What happened" : "Note (optional)"}</label>
                    <textarea id={`${id}-note`} value={note} maxLength={4000} onChange={(e) => setNote(e.target.value)} />
                  </>
                )}
                <button type="submit" className="action-button secondary" disabled={!canSubmit}>
                  Sign and submit
                </button>
              </fieldset>
            </form>
          )}
        </>
      )}
    </section>
  );
}
