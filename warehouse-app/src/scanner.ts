/**
 * QR payload parsing for the scan-to-open flow (#536). Accepts a full
 * ticket URL, a path containing `#/lot/<id>` or `/lot/<id>`, or a bare lot
 * id typed in by hand.
 */

export function parseLotIdFromScan(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  const hashMatch = /#\/lot\/([^/?#\s]+)/i.exec(text);
  if (hashMatch?.[1]) return decodeURIComponent(hashMatch[1]);
  const pathMatch = /\/lots?\/([^/?#\s]+)/i.exec(text);
  if (pathMatch?.[1]) return decodeURIComponent(pathMatch[1]);
  if (/^LOT-[A-Za-z0-9_-]+$/i.test(text)) return text;
  return null;
}

/** Converts a QR module matrix into RGBA pixels jsQR can decode. */
export function qrMatrixToRgba(matrix: { size: number; data: Uint8Array | number[] }, scale = 4, quiet = 2): Uint8ClampedArray {
  const side = (matrix.size + quiet * 2) * scale;
  const rgba = new Uint8ClampedArray(side * side * 4);
  rgba.fill(255);
  for (let row = 0; row < matrix.size; row++) {
    for (let col = 0; col < matrix.size; col++) {
      if (!matrix.data[row * matrix.size + col]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const y = (row + quiet) * scale + dy;
          const x = (col + quiet) * scale + dx;
          const i = (y * side + x) * 4;
          rgba[i] = 0;
          rgba[i + 1] = 0;
          rgba[i + 2] = 0;
        }
      }
    }
  }
  return rgba;
}
