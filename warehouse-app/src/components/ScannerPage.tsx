import { useCallback, useEffect, useRef, useState } from "react";
import jsQR from "jsqr";
import { parseLotIdFromScan } from "../scanner";

/**
 * Scan-to-open route (#536). Uses the phone camera through getUserMedia and
 * BarcodeDetector when available, falling back to jsQR frame decoding.
 * A manual entry box always works, including on devices without a camera.
 */
export function ScannerPage({ onOpenLot }: { onOpenLot: (lotId: string) => void }) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const [status, setStatus] = useState<string>("Point the camera at a lot ticket QR code.");
  const [error, setError] = useState<string | null>(null);
  const [manual, setManual] = useState("");
  const [scanning, setScanning] = useState(false);

  const stopCamera = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    setScanning(false);
  }, []);

  const handleText = useCallback(
    (text: string) => {
      const lotId = parseLotIdFromScan(text);
      if (!lotId) {
        setStatus("That code does not contain a lot ticket.");
        return;
      }
      stopCamera();
      onOpenLot(lotId);
    },
    [onOpenLot, stopCamera],
  );

  useEffect(() => stopCamera, [stopCamera]);

  const scanLoop = useCallback(() => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;
    if (video.readyState >= 2 && video.videoWidth > 0) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const decoded = jsQR(image.data, image.width, image.height);
        if (decoded?.data) {
          handleText(decoded.data);
          return;
        }
      }
    }
    rafRef.current = requestAnimationFrame(scanLoop);
  }, [handleText]);

  const startCamera = useCallback(async () => {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("This device has no camera API. Enter the lot ID instead.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
      setScanning(true);
      setStatus("Scanning…");
      rafRef.current = requestAnimationFrame(scanLoop);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Camera permission was refused.");
    }
  }, [scanLoop]);

  return (
    <section className="scanner-page" aria-labelledby="scanner-heading">
      <h2 id="scanner-heading">Scan lot ticket</h2>
      <p>{status}</p>
      <video ref={videoRef} playsInline muted aria-label="Camera preview" style={{ maxWidth: "100%" }} />
      <canvas ref={canvasRef} style={{ display: "none" }} />
      <div style={{ display: "flex", gap: "12px", flexWrap: "wrap" }}>
        <button type="button" onClick={() => void startCamera()} disabled={scanning}>
          {scanning ? "Camera active" : "Start camera"}
        </button>
        {scanning && (
          <button type="button" onClick={stopCamera}>
            Stop camera
          </button>
        )}
      </div>
      {error && <div className="error-banner" role="alert">{error}</div>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (manual.trim()) handleText(manual);
        }}
      >
        <label htmlFor="manual-lot-id">Lot ID or ticket URL</label>
        <input id="manual-lot-id" value={manual} onChange={(e) => setManual(e.target.value)} placeholder="LOT-..." />
        <button type="submit" disabled={!manual.trim()}>
          Open lot
        </button>
      </form>
    </section>
  );
}
