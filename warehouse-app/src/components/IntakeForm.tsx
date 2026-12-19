import { useState } from "react";
import type { LotIntakeRequest } from "../api";
import { compressImageBytes } from "../imageCompression";
import { newIdempotencyKey } from "../offlineIntake";

type PhotoPayload = NonNullable<LotIntakeRequest["photos"]>[number];

/**
 * Offline-first lot intake form (#533): per-bag or batch weights, moisture,
 * grade and compressed photos. Submission always queues the record first;
 * the panel syncs it when the network is available.
 */
export function IntakeForm({
  onSubmit,
  submitting = false,
  submitError = null,
}: {
  onSubmit: (payload: LotIntakeRequest) => void | Promise<void>;
  submitting?: boolean;
  submitError?: string | null;
}) {
  const [crop, setCrop] = useState("");
  const [gradeIndex, setGradeIndex] = useState("0");
  const [moisturePct, setMoisturePct] = useState("");
  const [mode, setMode] = useState<"per-bag" | "batch">("per-bag");
  const [bagWeightsText, setBagWeightsText] = useState("");
  const [batchWeightKg, setBatchWeightKg] = useState("");
  const [bagCount, setBagCount] = useState("1");
  const [contractId, setContractId] = useState("");
  const [photos, setPhotos] = useState<PhotoPayload[]>([]);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [compressing, setCompressing] = useState(false);

  const parsedBagWeights = bagWeightsText
    .split(/[\s,;]+/)
    .map((v) => v.trim())
    .filter(Boolean)
    .map(Number);
  const bagsValid =
    mode === "batch"
      ? Number.isFinite(Number(batchWeightKg)) && Number(batchWeightKg) > 0
      : parsedBagWeights.length > 0 && parsedBagWeights.every((n) => Number.isFinite(n) && n > 0);
  const totalWeight =
    mode === "batch"
      ? Number(batchWeightKg) || 0
      : parsedBagWeights.filter((n) => Number.isFinite(n)).reduce((a, b) => a + b, 0);
  const totalBags = mode === "batch" ? Math.max(1, Math.trunc(Number(bagCount) || 1)) : parsedBagWeights.length;

  const gradeNumber = Number(gradeIndex);
  const gradeValid = Number.isInteger(gradeNumber) && gradeNumber >= 0;
  const moistureNumber = Number(moisturePct);
  const moistureValid = moisturePct !== "" && Number.isFinite(moistureNumber) && moistureNumber >= 0 && moistureNumber <= 100;

  async function handlePhotos(files: FileList | null) {
    setPhotoError(null);
    if (!files || files.length === 0) {
      setPhotos([]);
      return;
    }
    setCompressing(true);
    try {
      const compressed: PhotoPayload[] = [];
      for (const file of Array.from(files)) {
        if (!file.type.startsWith("image/")) {
          setPhotoError("Only image photos can be attached.");
          continue;
        }
        const result = await compressImageBytes(file, file.name);
        compressed.push({
          fileName: result.fileName,
          mediaType: result.mediaType,
          contentBase64: result.contentBase64,
        });
      }
      setPhotos(compressed);
    } finally {
      setCompressing(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    if (!crop.trim()) {
      setFormError("Crop is required.");
      return;
    }
    if (!gradeValid) {
      setFormError("Grade must be a non-negative whole number.");
      return;
    }
    if (!moistureValid) {
      setFormError("Moisture must be a number from 0 to 100.");
      return;
    }
    if (!bagsValid) {
      setFormError(mode === "batch" ? "Batch weight must be greater than zero." : "Enter at least one positive bag weight.");
      return;
    }
    const payload: LotIntakeRequest = {
      idempotencyKey: newIdempotencyKey(),
      crop: crop.trim(),
      gradeIndex: gradeNumber,
      moisturePct: moistureNumber,
      ...(contractId.trim() ? { contractId: contractId.trim() } : {}),
      ...(mode === "batch"
        ? { batchWeightKg: Number(batchWeightKg), bagCount: totalBags }
        : { bagWeightsKg: parsedBagWeights }),
      ...(photos.length ? { photos } : {}),
    };
    await onSubmit(payload);
    // Clear only after a successful queue operation.
    setBagWeightsText("");
    setBatchWeightKg("");
    setPhotos([]);
  }

  const error = formError ?? photoError ?? submitError;

  return (
    <form className="intake-form" aria-labelledby="intake-heading" noValidate onSubmit={(e) => void handleSubmit(e)}>
      <h2 id="intake-heading">Record lot intake</h2>
      <p>Capture weights, moisture, grade and photos at the scale. Records save offline and sync when a connection returns.</p>

      <label htmlFor="intake-crop">Crop</label>
      <input id="intake-crop" value={crop} onChange={(e) => setCrop(e.target.value)} placeholder="Maize" />

      <label htmlFor="intake-grade">Grade index</label>
      <input
        id="intake-grade"
        type="number"
        min={0}
        step={1}
        value={gradeIndex}
        onChange={(e) => setGradeIndex(e.target.value)}
      />

      <label htmlFor="intake-moisture">Moisture (%)</label>
      <input
        id="intake-moisture"
        type="number"
        min={0}
        max={100}
        step="0.1"
        value={moisturePct}
        onChange={(e) => setMoisturePct(e.target.value)}
      />

      <label htmlFor="intake-mode">Weighing mode</label>
      <select id="intake-mode" value={mode} onChange={(e) => setMode(e.target.value as "per-bag" | "batch")}>
        <option value="per-bag">Per-bag weights</option>
        <option value="batch">Batch weight</option>
      </select>

      {mode === "per-bag" ? (
        <>
          <label htmlFor="intake-bag-weights">Bag weights (kg, one per line or comma-separated)</label>
          <textarea
            id="intake-bag-weights"
            value={bagWeightsText}
            onChange={(e) => setBagWeightsText(e.target.value)}
            rows={4}
            placeholder="50, 50, 50"
          />
        </>
      ) : (
        <>
          <label htmlFor="intake-batch-weight">Batch weight (kg)</label>
          <input
            id="intake-batch-weight"
            type="number"
            min={0}
            step="0.1"
            value={batchWeightKg}
            onChange={(e) => setBatchWeightKg(e.target.value)}
          />
          <label htmlFor="intake-bag-count">Bag count</label>
          <input
            id="intake-bag-count"
            type="number"
            min={1}
            step={1}
            value={bagCount}
            onChange={(e) => setBagCount(e.target.value)}
          />
        </>
      )}

      <p className="intake-summary" role="status">
        {totalBags} bag{totalBags === 1 ? "" : "s"} · {totalWeight.toFixed(2)} kg
      </p>

      <label htmlFor="intake-contract-id">Contract ID (optional)</label>
      <input
        id="intake-contract-id"
        value={contractId}
        onChange={(e) => setContractId(e.target.value)}
        placeholder="C..."
        spellCheck={false}
      />

      <label htmlFor="intake-photos">Photos (compressed before saving)</label>
      <input
        id="intake-photos"
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => void handlePhotos(e.target.files)}
      />
      {compressing && <p role="status">Compressing photos…</p>}
      {photos.length > 0 && <p role="status">{photos.length} photo{photos.length === 1 ? "" : "s"} ready</p>}

      {error && <div className="error-banner" role="alert">{error}</div>}

      <button type="submit" disabled={submitting || compressing} aria-busy={submitting}>
        {submitting ? "Saving…" : "Queue intake"}
      </button>
    </form>
  );
}
