import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import type { CanonicalTerms } from "./terms.js";
import { AGREEMENT_LABELS } from "./labels.js";

/**
 * The agreement PDF is always rendered in English. `pdf-lib`'s built-in
 * fonts only support the WinAnsi encoding, which cannot represent most of
 * the Yoruba/Hausa/Igbo diacritics `labels.ts` carries — embedding a
 * Unicode font just for this would add a binary font asset and a new
 * font-embedding dependency for one document. The bilingual requirement
 * is met instead by `GET /commitments/:contractId/agreement/terms`,
 * which returns the same terms with localized field labels as JSON for
 * coop-pwa (already Unicode-safe, being HTML) to render on-screen; the
 * PDF itself stays the hash-bound legal artifact, in the one encoding
 * every reader and the verify route can count on.
 */
const PAGE_MARGIN = 50;
const LINE_HEIGHT = 16;
const PAGE_SIZE: [number, number] = [612, 792]; // US Letter

export interface AgreementLine {
  label: string;
  value: string;
}

/** The term rows the PDF prints, in order — exposed so the snapshot test can assert every one actually made it onto the page. */
export function agreementLines(terms: CanonicalTerms): AgreementLine[] {
  const l = AGREEMENT_LABELS.en;
  const lines: AgreementLine[] = [
    { label: l.contractIdLabel, value: terms.contractId },
    { label: l.buyer, value: terms.buyer },
    { label: l.cooperative, value: terms.cooperative },
    { label: l.warehouseOperator, value: terms.warehouseOperator },
    { label: l.token, value: terms.token },
    { label: l.totalAmount, value: terms.totalAmount },
    { label: l.advance1Bps, value: String(terms.advance1Bps) },
    { label: l.advance2Bps, value: String(terms.advance2Bps) },
    { label: l.claimWindowSecs, value: terms.claimWindowSecs },
    { label: l.remainderWindowSecs, value: terms.remainderWindowSecs },
    { label: l.deliveryDeadline, value: terms.deliveryDeadline },
    { label: l.contractedQuantity, value: String(terms.contractedQuantity) },
    { label: l.gradePriceBps, value: terms.gradePriceBps.join(", ") },
  ];
  if (terms.oracleConfig) {
    lines.push(
      { label: l.oracleContract, value: terms.oracleConfig.oracleContract },
      { label: l.priceAsset, value: terms.oracleConfig.priceAsset },
      { label: l.oracleMaxAgeSecs, value: terms.oracleConfig.maxAgeSecs },
      { label: l.denominatedAmount, value: terms.oracleConfig.denominatedAmount },
    );
  } else {
    lines.push({ label: l.oracleHeading, value: l.noOracle });
  }
  return lines;
}

/**
 * Renders the signed agreement PDF for one commitment's terms. `termsHash`
 * is both printed in the footer (`hashFooter: <hex>`) and set as the
 * document's Subject metadata — the verify route reads the Subject back
 * out of an uploaded PDF rather than re-parsing page text, so it survives
 * any future change to the page layout.
 */
export async function renderAgreementPdf(terms: CanonicalTerms, termsHash: string): Promise<Uint8Array> {
  const l = AGREEMENT_LABELS.en;
  const doc = await PDFDocument.create();
  doc.setTitle(l.title);
  doc.setSubject(`harvestlock-terms-hash:sha256:${termsHash}`);
  doc.setKeywords(["HarvestLock", "agreement", terms.contractId]);

  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  let page = doc.addPage(PAGE_SIZE);
  let y = PAGE_SIZE[1] - PAGE_MARGIN;

  function newPageIfNeeded() {
    if (y < PAGE_MARGIN + LINE_HEIGHT * 3) {
      page = doc.addPage(PAGE_SIZE);
      y = PAGE_SIZE[1] - PAGE_MARGIN;
    }
  }

  function drawLine(text: string, opts: { font?: typeof font; size?: number } = {}) {
    newPageIfNeeded();
    page.drawText(text, {
      x: PAGE_MARGIN,
      y,
      size: opts.size ?? 11,
      font: opts.font ?? font,
      color: rgb(0, 0, 0),
    });
    y -= LINE_HEIGHT;
  }

  drawLine(l.title, { font: bold, size: 16 });
  y -= LINE_HEIGHT / 2;
  for (const word of wrap(l.intro, 95)) drawLine(word, { size: 10 });
  y -= LINE_HEIGHT / 2;

  for (const { label, value } of agreementLines(terms)) {
    newPageIfNeeded();
    drawLine(`${label}: ${value}`);
  }

  y -= LINE_HEIGHT;
  drawLine(`${l.hashFooter}: ${termsHash}`, { font: bold, size: 9 });

  // useObjectStreams: false — pdf-lib's default compressed object/xref
  // streams aren't readable by the much older pdfjs bundled inside
  // pdf-parse (used by test/agreement.test.ts to extract text for the
  // snapshot assertion), which otherwise intermittently throws
  // InvalidPDFException on an otherwise well-formed PDF.
  return doc.save({ useObjectStreams: false });
}

/** Simple greedy word wrap — the intro paragraph is the only long-form text on the page. */
function wrap(text: string, maxChars: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length > maxChars) {
      if (current) lines.push(current);
      current = word;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/** Reads back the terms hash a PDF was generated with, from its Subject metadata — null if the PDF has none or isn't ours. */
export async function extractTermsHash(pdfBytes: Uint8Array): Promise<string | null> {
  const doc = await PDFDocument.load(pdfBytes, { updateMetadata: false });
  const subject = doc.getSubject();
  const match = subject?.match(/^harvestlock-terms-hash:sha256:([0-9a-f]{64})$/);
  return match ? match[1]! : null;
}
