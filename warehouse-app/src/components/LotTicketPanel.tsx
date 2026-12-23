import { useState } from "react";
import type { Lot } from "../api";
import { downloadLotCertificatePdf, getLotCertificate, createLotCertificate, type LotCertificateRecord } from "../api";
import { downloadTicketPdf, generateTicketPdf, type TicketFormat } from "../ticket";

/** Lot summary and printable QR ticket buttons (#536), plus the portable quality certificate (#538). */
export function LotTicketPanel({ lot, onBack }: { lot: Lot; onBack?: () => void }) {
  const [busyFormat, setBusyFormat] = useState<TicketFormat | null>(null);
  const [certificate, setCertificate] = useState<LotCertificateRecord | null>(null);
  const [inspector, setInspector] = useState("");
  const [certBusy, setCertBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function generateCertificate() {
    setCertBusy(true);
    setError(null);
    try {
      const existing = await getLotCertificate(lot.id).catch(() => null);
      setCertificate(existing ?? (await createLotCertificate(lot.id, inspector)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCertBusy(false);
    }
  }

  async function downloadCertificate() {
    setCertBusy(true);
    setError(null);
    try {
      const blob = await downloadLotCertificatePdf(lot.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `quality-certificate-${certificate?.certificateId ?? lot.id}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCertBusy(false);
    }
  }

  async function print(format: TicketFormat) {
    setBusyFormat(format);
    setError(null);
    try {
      const pdf = await generateTicketPdf(lot, format);
      downloadTicketPdf(pdf, lot.id, format);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyFormat(null);
    }
  }

  return (
    <section className="lot-ticket-panel card" aria-labelledby="lot-heading">
      <div className="detail-header">
        <h2 id="lot-heading">Lot {lot.id}</h2>
        {onBack && (
          <button type="button" onClick={onBack}>
            Back
          </button>
        )}
      </div>
      <dl className="party-grid">
        <div>
          <dt>Crop</dt>
          <dd>{lot.crop}</dd>
        </div>
        <div>
          <dt>Grade</dt>
          <dd>{lot.gradeIndex}</dd>
        </div>
        <div>
          <dt>Weight</dt>
          <dd>{lot.weightKg} kg</dd>
        </div>
        <div>
          <dt>Bags</dt>
          <dd>{lot.bagCount}</dd>
        </div>
        <div>
          <dt>Moisture</dt>
          <dd>{lot.moisturePct === null ? "—" : `${lot.moisturePct}%`}</dd>
        </div>
        <div>
          <dt>Commitment</dt>
          <dd>{lot.boundContractId ?? lot.contractId ?? "Unbound"}</dd>
        </div>
      </dl>
      {error && <div className="error-banner" role="alert">{error}</div>}
      <div className="certificate-panel" aria-label="Quality certificate">
        <h3>Quality certificate</h3>
        {certificate ? (
          <p>
            Certificate <strong>{certificate.certificateId}</strong> · hash {certificate.dataHash.slice(0, 16)}…
          </p>
        ) : (
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "end" }}>
            <label htmlFor="certificate-inspector">
              Inspector
              <input
                id="certificate-inspector"
                value={inspector}
                onChange={(e) => setInspector(e.target.value)}
                placeholder="Inspector name"
              />
            </label>
            <button type="button" onClick={() => void generateCertificate()} disabled={certBusy || inspector.trim() === ""}>
              {certBusy ? "Generating…" : "Generate certificate"}
            </button>
          </div>
        )}
        {certificate && (
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginTop: "8px" }}>
            <button type="button" onClick={() => void downloadCertificate()} disabled={certBusy}>
              {certBusy ? "Preparing…" : "Download certificate PDF"}
            </button>
            <a href={`#/verify/${encodeURIComponent(certificate.certificateId)}`}>Open public verification page</a>
          </div>
        )}
      </div>
      <div style={{ display: "flex", gap: "12px", flexWrap: "wrap" }}>
        <button type="button" onClick={() => void print("a6")} disabled={busyFormat !== null}>
          {busyFormat === "a6" ? "Rendering…" : "Download A6 ticket"}
        </button>
        <button type="button" onClick={() => void print("thermal58")} disabled={busyFormat !== null}>
          {busyFormat === "thermal58" ? "Rendering…" : "Download 58 mm thermal ticket"}
        </button>
      </div>
    </section>
  );
}
