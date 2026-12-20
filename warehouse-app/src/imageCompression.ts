/**
 * Client-side photo compression for offline lot intake (#533). Redrawing a
 * photo through a canvas both shrinks it and drops EXIF metadata (including
 * GPS location), so the queued payload stays small and private.
 */

export interface CompressedPhoto {
  fileName: string;
  mediaType: string;
  contentBase64: string;
  bytes: Uint8Array;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export async function compressImageBytes(
  input: Blob,
  fileName: string,
  options: { maxDimension?: number; quality?: number } = {},
): Promise<CompressedPhoto> {
  const maxDimension = options.maxDimension ?? 1280;
  const quality = options.quality ?? 0.72;
  const originalType = input.type || "image/jpeg";
  const fallback = async (): Promise<CompressedPhoto> => {
    const bytes = new Uint8Array(await input.arrayBuffer());
    return {
      fileName,
      mediaType: originalType,
      contentBase64: toBase64(bytes),
      bytes,
    };
  };

  if (typeof document === "undefined" || typeof createImageBitmap !== "function" || typeof HTMLCanvasElement === "undefined") {
    return fallback();
  }

  try {
    const bitmap = await createImageBitmap(input);
    const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return fallback();
    ctx.drawImage(bitmap, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (!blob) return fallback();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return {
      fileName: fileName.replace(/\.[^.]+$/, "") + ".jpg",
      mediaType: "image/jpeg",
      contentBase64: toBase64(bytes),
      bytes,
    };
  } catch {
    return fallback();
  }
}
