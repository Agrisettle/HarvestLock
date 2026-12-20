import QRCode from "qrcode";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import type { Lot } from "./api";

/**
 * Printable QR lot tickets (#536). A6 and 58 mm thermal layouts carry a QR
 * code that opens the lot's scan-to-open URL, plus the lot id, crop, grade
 * and weight.
 */

export type TicketFormat = "a6" | "thermal58";

const MM = 72 / 25.4;

export const TICKET_SIZES: Record<TicketFormat, { width: number; height: number }> = {
  a6: { width: 105 * MM, height: 148 * MM },
  thermal58: { width: 58 * MM, height: 140 * MM },
};

export interface QrMatrix {
  size: number;
  data: Uint8Array;
}

/** The URL encoded in a lot ticket's QR code. */
export function ticketOpenUrl(lotId: string, origin?: string): string {
  const base = origin ?? (typeof window !== "undefined" ? window.location.origin : "https://harvestlock.example");
  return `${base.replace(/\/+$/, "")}/#/lot/${encodeURIComponent(lotId)}`;
}

/** Deterministic QR matrix for a ticket URL. */
export function createQrMatrix(text: string): QrMatrix {
  const qr = QRCode.create(text, { errorCorrectionLevel: "M" });
  const modules = qr.modules as unknown as { size: number; data: Uint8Array | number[] };
  return { size: modules.size, data: Uint8Array.from(modules.data) };
}

export interface TicketData {
  lotId: string;
  crop: string;
  gradeIndex: number;
  weightKg: number;
  moisturePct?: number | null;
  contractId?: string | null;
}

export function ticketDataFromLot(lot: Lot): TicketData {
  return {
    lotId: lot.id,
    crop: lot.crop,
    gradeIndex: lot.gradeIndex,
    weightKg: lot.weightKg,
    moisturePct: lot.moisturePct,
    contractId: lot.contractId,
  };
}

function drawQr(
  page: PDFPage,
  matrix: QrMatrix,
  x: number,
  yTop: number,
  size: number,
): void {
  const quiet = 2;
  const cells = matrix.size + quiet * 2;
  const cell = size / cells;
  for (let row = 0; row < matrix.size; row++) {
    for (let col = 0; col < matrix.size; col++) {
      if (!matrix.data[row * matrix.size + col]) continue;
      page.drawRectangle({
        x: x + (col + quiet) * cell,
        y: yTop - (row + quiet + 1) * cell,
        width: cell + 0.05,
        height: cell + 0.05,
        color: rgb(0, 0, 0),
      });
    }
  }
}

function centeredText(page: PDFPage, text: string, font: PDFFont, size: number, y: number, width: number): void {
  const textWidth = font.widthOfTextAtSize(text, size);
  page.drawText(text, { x: Math.max(4, (width - textWidth) / 2), y, size, font, color: rgb(0, 0, 0) });
}

/** Renders one lot ticket as a singe-page PDF. */
export async function generateTicketPdf(lot: Lot | TicketData, format: TicketFormat = "a6"): Promise<Uint8Array> {
  const data: TicketData =
    "lotId" in lot ? lot : ticketDataFromLot(lot as Lot);
  const { width, height } = TICKET_SIZES[format];
  const doc = await PDFDocument.create();
  doc.setTitle(`HarvestLock lot ticket ${data.lotId}`);
  const page = doc.addPage([width, height]);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const regular = await doc.embedFont(StandardFonts.Helvetica);

  const margin = format === "a6" ? 18 : 10;
  const qrSize = format === "a6" ? Math.min(width - margin * 2, 170) : width - margin * 2;
  const qrMatrix = createQrMatrix(ticketOpenUrl(data.lotId));
  const qrTop = height - margin;
  drawQr(page, qrMatrix, (width - qrSize) / 2, qrTop, qrSize);

  let cursor = qrTop - qrSize - (format === "a6" ? 26 : 18);
  const titleSize = format === "a6" ? 16 : 12;
  centeredText(page, "HarvestLock", bold, titleSize, cursor, width);
  cursor -= format === "a6" ? 20 : 15;

  const bodySize = format === "a6" ? 11 : 9;
  const lines = [
    `Lot ${data.lotId}`,
    `Crop: ${data.crop}`,
    `Grade: ${data.gradeIndex}`,
    `Weight: ${data.weightKg} kg`,
  ];
  if (data.moisturePct !== undefined && data.moisturePct !== null) lines.push(`Moisture: ${data.moisturePct}%`);
  if (data.contractId) lines.push(`Contract: ${data.contractId}`);
  for (const line of lines) {
    if (cursor < margin) break;
    centeredText(page, line, regular, bodySize, cursor, width);
    cursor -= format === "a6" ? 16 : 12;
  }

  return doc.save();
}

export function ticketPdfBlob(pdf: Uint8Array): Blob {
  return new Blob([pdf as BlobPart], { type: "application/pdf" });
}

/** Triggers a browser download of the generated PDF. */
export function downloadTicketPdf(pdf: Uint8Array, lotId: string, format: TicketFormat): void {
  if (typeof document === "undefined") return;
  const blob = ticketPdfBlob(pdf);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `lot-${lotId}-${format}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
