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
import { hasTranslationKey, useI18n, type Translate } from "../i18n";

function roleOf(t: Translate, commitment: CommitmentDetail, address: string): string {
  if (address === commitment.buyer) return t("evidence.role.buyer");
  if (address === commitment.cooperative) return t("evidence.role.cooperative");
  if (address === commitment.warehouse_operator) return t("evidence.role.warehouse");
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function eventText(t: Translate, type: string): string {
  const key = `evidence.event.${type}`;
  return hasTranslationKey(key) ? t(key) : type;
}

/** One line of what an item says, beyond its type. */
export function describeItem(t: Translate, item: TimelineItem): string | null {
  const d = item.detail;
  if (item.source === "intake" && item.type === "lot_regraded") {
    return t("evidence.detail.regrade", { lot: String(d.lotId), from: String(d.previousGrade), to: String(d.newGrade), reason: String(d.reason) });
  }
  if (item.source === "intake") {
    return t("evidence.detail.booking", { kg: String(d.quantityKg), day: String(d.day), slot: String(d.slotTime), warehouse: String(d.warehouseId) });
  }
  if (item.source === "mediation" && typeof d.body === "string") return d.body;
  if (item.source === "evidence") {
    if (item.type === "reading") {
      const r = d.reading as { label: string; value: string; unit: string | null };
      const vars = { label: r.label, value: r.value, unit: r.unit ?? "" };
      return (d.note ? t("evidence.detail.readingNote", { ...vars, note: String(d.note) }) : t("evidence.detail.reading", vars)).replace(/ +/g, " ").trim();
    }
    if (item.type === "file") {
      const f = d.file as { name: string; sizeBytes: number };
      return t("evidence.detail.file", { name: f.name, kb: String(Math.max(1, Math.round(f.sizeBytes / 1024))) });
    }
    return typeof d.note === "string" ? d.note : null;
  }
  return null;
}

/**
 * coop-pwa's copy of buyer-app's EvidenceTimeline (issue #579), with every
 * string going through the i18n catalog. See buyer-app's component for the
 * flow.
 */
export function EvidenceTimeline({ commitment, contractId, walletAddress }: { commitment: CommitmentDetail; contractId: string; walletAddress: string }) {
  const { t, intlLocale } = useI18n();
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

  const isParty = [commitment.buyer, commitment.cooperative, commitment.warehouse_operator].includes(walletAddress);
  const time = (iso: string) => new Date(iso).toLocaleString(intlLocale);

  function meta(item: TimelineItem) {
    const vars = { source: t(`evidence.source.${item.source}`), time: time(item.at) };
    if (!item.actor) return t("evidence.meta", vars);
    return t(item.actor === walletAddress ? "evidence.metaActorYou" : "evidence.metaActor", { ...vars, actor: roleOf(t, commitment, item.actor) });
  }

  return (
    <section className="evidence" aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`}>{t("evidence.heading")}</h3>
      <p className="evidence-note">{t("evidence.intro")}</p>
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      <button type="button" className="action-button secondary" disabled={busy} onClick={() => void load()}>
        {timeline ? t("evidence.refresh") : t("evidence.open")}
      </button>

      {timeline && (
        <>
          {timeline.items.length === 0 ? (
            <p className="evidence-note">{t("evidence.empty")}</p>
          ) : (
            <ol className="evidence-timeline" aria-label={t("evidence.listLabel")}>
              {timeline.items.map((item) => {
                const detail = describeItem(t, item);
                const superseded = item.source === "evidence" && Boolean(item.detail.supersededBy);
                const own = item.source === "evidence" && item.actor === walletAddress;
                return (
                  <li key={`${item.source}-${item.id}`} className={`evidence-item evidence-${item.source}${superseded ? " evidence-superseded" : ""}`}>
                    <p className="evidence-meta">{meta(item)}</p>
                    <p>
                      <strong>{eventText(t, item.type)}</strong>
                      {detail && <span>{t("evidence.withDetail", { detail })}</span>}
                    </p>
                    {item.source === "evidence" && (
                      <p className="evidence-hash">
                        <span title={String(item.detail.contentSha256)}>{t("evidence.hash", { hash: String(item.detail.contentSha256).slice(0, 16) })}</span>
                        {Boolean(item.detail.supersedes) && <span>{t("evidence.tag", { text: t("evidence.corrects") })}</span>}
                        {superseded && <span>{t("evidence.tag", { text: t("evidence.superseded") })}</span>}
                      </p>
                    )}
                    {item.source === "evidence" && item.type === "file" && (
                      <button type="button" className="action-button secondary" onClick={() => void download(item)}>
                        {t("evidence.download")}
                      </button>
                    )}
                    {own && !superseded && timeline.disputed && (
                      <button
                        type="button"
                        className="action-button secondary"
                        disabled={busy}
                        onClick={() => {
                          setCorrecting(item);
                          setKind(item.type as EvidenceKind);
                        }}
                      >
                        {t("evidence.correct")}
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
                <legend>{correcting ? t("evidence.legendCorrect", { time: time(correcting.at) }) : t("evidence.legendAdd")}</legend>
                {correcting && (
                  <p className="evidence-note">
                    {t("evidence.correctNote")}{" "}
                    <button type="button" className="link-button" onClick={() => setCorrecting(null)}>
                      {t("evidence.cancelCorrection")}
                    </button>
                  </p>
                )}
                {(["note", "reading", "file"] as const).map((k) => (
                  <label key={k}>
                    <input type="radio" name={`${id}-kind`} checked={kind === k} onChange={() => setKind(k)} /> {eventText(t, k)}
                  </label>
                ))}
                {kind === "reading" && (
                  <>
                    <label htmlFor={`${id}-label`}>{t("evidence.labelLabel")}</label>
                    <input
                      id={`${id}-label`}
                      value={label}
                      maxLength={80}
                      placeholder={t("evidence.labelPlaceholder")}
                      onChange={(e) => setLabel(e.target.value)}
                    />
                    <label htmlFor={`${id}-value`}>{t("evidence.valueLabel")}</label>
                    <input
                      id={`${id}-value`}
                      inputMode="decimal"
                      value={value}
                      aria-invalid={value !== "" && !valueValid}
                      onChange={(e) => setValue(e.target.value)}
                    />
                    <label htmlFor={`${id}-unit`}>{t("evidence.unitLabel")}</label>
                    <input
                      id={`${id}-unit`}
                      value={unit}
                      maxLength={20}
                      placeholder={t("evidence.unitPlaceholder")}
                      onChange={(e) => setUnit(e.target.value)}
                    />
                  </>
                )}
                {kind === "file" && (
                  <>
                    <label htmlFor={`${id}-file`}>{t("evidence.fileLabel")}</label>
                    <input
                      id={`${id}-file`}
                      ref={fileInput}
                      type="file"
                      aria-describedby={`${id}-file-hint`}
                      onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                    />
                    <p id={`${id}-file-hint`} className="evidence-note">
                      {file && file.size > MAX_FILE_BYTES ? t("evidence.fileTooBig") : t("evidence.fileHint")}
                    </p>
                  </>
                )}
                {kind !== "file" && (
                  <>
                    <label htmlFor={`${id}-note`}>{kind === "note" ? t("evidence.noteLabel") : t("evidence.noteOptional")}</label>
                    <textarea id={`${id}-note`} value={note} maxLength={4000} onChange={(e) => setNote(e.target.value)} />
                  </>
                )}
                <button type="submit" className="action-button secondary" disabled={!canSubmit}>
                  {t("evidence.submit")}
                </button>
              </fieldset>
            </form>
          )}
        </>
      )}
    </section>
  );
}
