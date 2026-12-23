import { useState } from "react";
import { verifyQualityCertificate, type CertificateVerification } from "../api";

/** Accepts a pasted certificate id or text from a scanned QR code. */
export function extractCertificateId(input: string): string {
  const match = input.match(/QC-[A-Z0-9-]+/i);
  return (match ? match[0] : input.trim()).toUpperCase();
}

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/**
 * Public quality-certificate verification page (#538). Paste or scan a
 * certificate id to view the recorded intake data and hash match, or upload
 * the PDF itself. Any altered PDF fails verification.
 */
export function CertificateVerifyPage({ initialCertificateId = "" }: { initialCertificateId?: string }) {
  const [input, setInput] = useState(initialCertificateId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CertificateVerification | null>(null);

  async function verify(overrides: { certificateId?: string; fileBase64?: string } = {}) {
    const certificateId = overrides.certificateId ?? (input.trim() ? extractCertificateId(input) : undefined);
    if (!certificateId && !overrides.fileBase64) {
      setError("Paste or scan a certificate id, or choose a certificate PDF.");
      return;
    }
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await verifyQualityCertificate({ certificateId, fileBase64: overrides.fileBase64 }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="verify-page card" aria-labelledby="verify-heading">
      <h2 id="verify-heading">Verify a quality certificate</h2>
      <p>Paste or scan the certificate id printed on the PDF, or upload the PDF to check every byte.</p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void verify();
        }}
      >
        <label htmlFor="certificate-id-input">Certificate id or scanned code</label>
        <input
          id="certificate-id-input"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="QC-..."
          spellCheck={false}
        />
        <button type="submit" disabled={busy}>
          {busy ? "Verifying…" : "Verify certificate"}
        </button>
      </form>
      <label htmlFor="certificate-pdf-upload">Or upload the certificate PDF</label>
      <input
        id="certificate-pdf-upload"
        type="file"
        accept="application/pdf"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          void fileToBase64(file).then((fileBase64) => verify({ fileBase64 }));
        }}
      />
      {error && <div className="error-banner" role="alert">{error}</div>}
      {result && (
        <div className={result.valid ? "verify-result valid" : "verify-result invalid"} role="status" aria-live="polite">
          <h3>{result.valid ? "Certificate is valid" : "Certificate failed verification"}</h3>
          {result.reason && <p>{result.reason}</p>}
          {result.hash && (
            <p>
              Data hash: <code>{result.hash}</code> ({result.hashMatches ? "matches" : "does not match"})
            </p>
          )}
          {result.pdfIntegrityMatches !== null && (
            <p>PDF bytes: {result.pdfIntegrityMatches ? "match the issued certificate" : "were altered"}</p>
          )}
          {result.record && (
            <dl className="party-grid">
              <div><dt>Certificate</dt><dd>{result.record.certificateId}</dd></div>
              <div><dt>Lot</dt><dd>{result.record.lotId}</dd></div>
              <div><dt>Crop</dt><dd>{result.record.crop}</dd></div>
              <div><dt>Grade</dt><dd>{result.record.gradeIndex}</dd></div>
              <div><dt>Weight</dt><dd>{result.record.weightKg} kg</dd></div>
              <div><dt>Moisture</dt><dd>{result.record.moisturePct === null ? "—" : `${result.record.moisturePct}%`}</dd></div>
              <div><dt>Inspector</dt><dd>{result.record.inspector}</dd></div>
              <div><dt>Issued</dt><dd>{result.record.issuedAt}</dd></div>
            </dl>
          )}
        </div>
      )}
    </section>
  );
}
