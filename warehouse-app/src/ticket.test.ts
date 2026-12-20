import { describe, it, expect } from "vitest";
import jsQR from "jsqr";
import { PDFDocument } from "pdf-lib";
import type { Lot } from "./api";
import {
  TICKET_SIZES,
  createQrMatrix,
  generateTicketPdf,
  ticketOpenUrl,
} from "./ticket";
import { parseLotIdFromScan, qrMatrixToRgba } from "./scanner";

const lot: Lot = {
  id: "LOT-2026-ABC123",
  lotId: "LOT-2026-ABC123",
  crop: "Maize",
  gradeIndex: 1,
  weightKg: 2500,
  moisturePct: 13.5,
  bagCount: 50,
  bagWeightsKg: Array.from({ length: 50 }, () => 50),
  warehouseAddress: null,
  contractId: "CDJGUBCZIDNNWXW2I5PQ6AIOTRR34ISWIZCUK2QDF5XURZANDAVJLMQY",
  boundContractId: null,
  photoHashes: [],
  photos: [],
  createdAt: "2026-12-19T00:00:00.000Z",
};

describe("QR lot tickets (#536)", () => {
  it("encodes the ticket URL in a QR that decodes reliably", () => {
    const url = ticketOpenUrl(lot.id, "https://warehouse.example");
    expect(url).toBe("https://warehouse.example/#/lot/LOT-2026-ABC123");
    const matrix = createQrMatrix(url);
    const rgba = qrMatrixToRgba(matrix, 6, 4);
    const side = (matrix.size + 8) * 6;
    const decoded = jsQR(rgba, side, side);
    expect(decoded?.data).toBe(url);
    expect(parseLotIdFromScan(decoded!.data)).toBe(lot.id);
  });

  it("renders an A6 ticket PDF", async () => {
    const bytes = await generateTicketPdf(lot, "a6");
    expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe("%PDF-");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    const { width, height } = doc.getPage(0).getSize();
    expect(width).toBeCloseTo(TICKET_SIZES.a6.width, 1);
    expect(height).toBeCloseTo(TICKET_SIZES.a6.height, 1);
    expect(doc.getTitle()).toContain(lot.id);
  });

  it("renders a 58 mm thermal ticket PDF", async () => {
    const bytes = await generateTicketPdf(lot, "thermal58");
    expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe("%PDF-");
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(1);
    const { width, height } = doc.getPage(0).getSize();
    expect(width).toBeCloseTo(TICKET_SIZES.thermal58.width, 1);
    expect(height).toBeCloseTo(TICKET_SIZES.thermal58.height, 1);
    expect(doc.getTitle()).toContain(lot.id);
  });
});

describe("scan-to-open parsing", () => {
  it("extracts the lot id from a ticket URL, hash route, path or bare id", () => {
    expect(parseLotIdFromScan("https://x.example/#/lot/LOT-123")).toBe("LOT-123");
    expect(parseLotIdFromScan("/lots/LOT-456")).toBe("LOT-456");
    expect(parseLotIdFromScan("LOT-789")).toBe("LOT-789");
    expect(parseLotIdFromScan("https://x.example/")).toBeNull();
  });
});
