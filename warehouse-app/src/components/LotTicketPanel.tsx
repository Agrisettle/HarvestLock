import { useState } from "react";
import type { Lot } from "../api";
import { downloadTicketPdf, generateTicketPdf, type TicketFormat } from "../ticket";

/** Lot summary and printable QR ticket buttons (#536). */
export function LotTicketPanel({ lot, onBack }: { lot: Lot; onBack?: () => void }) {
  const [busyFormat, setBusyFormat] = useState<TicketFormat | null>(null);
  const [error, setError] = useState<string | null>(null);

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
