import { useEffect, useState } from "react";
import type { Lot } from "../api";

function formatGradeLabel(index: number, bps: number): string {
  return `Grade ${index} — ${(bps / 100).toFixed(2)}% of unit price`;
}

/**
 * The one-time, irreversible attestation: `confirm_delivery(delivered_quantity,
 * grade_index)`. lib.rs computes `settlement_bps` from these two numbers
 * against the pre-agreed `grade_price_bps` table and `settle` pays out
 * against it — this contract doesn't arbitrate a grade/quantity dispute,
 * that's the warehouse operator's own appeals process (PRD's edge-case
 * table), which is why the confirmation copy below says so plainly rather
 * than implying HarvestLock could undo or referee it later.
 *
 * #534: when `lots` is supplied the operator picks a recorded intake lot and
 * the delivered quantity and grade are pre-filled read-only from that lot,
 * so the two numbers come from intake data instead of free typing.
 */
/*
 * Loading/error/empty states (UX audit, #183):
 *   • Loading   — `submitting` disables the button and flips its label to
 *     "Confirming…"; the form stays visible while the transaction builds,
 *     signs and submits, so the operator isn't looking at a blank screen.
 *   • Error     — `submitError` renders the shared `error-banner` with the
 *     specific upstream message (api.ts's `get`/`post` surface
 *     `${path} -> ${status}: ${body}`), never a generic "something went wrong".
 *   • Empty     — when lot binding is on and no intake lot exists, the form
 *     says so and keeps submit disabled.
 */

export function ConfirmDeliveryForm({
  contractedQuantity,
  gradePriceBps,
  onSubmit,
  submitting,
  submitError,
  lots,
}: {
  contractedQuantity: number;
  gradePriceBps: number[];
  onSubmit: (deliveredQuantity: number, gradeIndex: number, lotId?: string) => void;
  submitting: boolean;
  submitError: string | null;
  /** When provided, confirmation is bound to one of these recorded intake lots. */
  lots?: Lot[];
}) {
  const [deliveredQuantity, setDeliveredQuantity] = useState(String(contractedQuantity));
  const [gradeIndex, setGradeIndex] = useState(0);
  const [selectedLotId, setSelectedLotId] = useState(lots?.[0]?.id ?? "");
  useEffect(() => {
    if (lots === undefined) return;
    if (lots.length === 0) {
      setSelectedLotId("");
    } else if (!lots.some((lot) => lot.id === selectedLotId)) {
      setSelectedLotId(lots[0]!.id);
    }
  }, [lots, selectedLotId]);
  const boundToLot = lots !== undefined;
  const selectedLot = boundToLot ? lots.find((lot) => lot.id === selectedLotId) ?? null : null;

  const parsedQuantity = boundToLot ? selectedLot?.weightKg ?? NaN : Number(deliveredQuantity);
  const effectiveGrade = boundToLot ? selectedLot?.gradeIndex ?? 0 : gradeIndex;
  const quantityValid = Number.isInteger(parsedQuantity) && parsedQuantity >= 0;
  // Mirrors api/src/server.ts's confirm-delivery guard; a negative or
  // non-integer attestation must fail fast instead of sliding through the
  // disabled button with no explanation.
  const quantityError = quantityValid
    ? null
    : boundToLot
      ? selectedLot
        ? `Lot ${selectedLot.id} weight ${selectedLot.weightKg} kg is not a whole number of kg.`
        : null
      : `Delivered quantity must be a non-negative integer.`;
  const gradeError =
    boundToLot && selectedLot && !gradePriceBps[selectedLot.gradeIndex]
      ? `Lot ${selectedLot.id} grade ${selectedLot.gradeIndex} is outside this commitment's grade schedule.`
      : null;
  const canSubmit = quantityValid && !gradeError && (!boundToLot || selectedLot !== null);

  return (
    <form
      className="confirm-delivery-form"
      aria-labelledby="confirm-delivery-heading"
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSubmit) return;
        if (selectedLot) onSubmit(parsedQuantity, effectiveGrade, selectedLot.id);
        else onSubmit(parsedQuantity, effectiveGrade);
      }}
    >
      <h2 id="confirm-delivery-heading">Confirm delivery</h2>
      <p>
        Attest what actually arrived, against the {contractedQuantity}-unit contracted quantity. This can't be
        corrected afterward — a grade or quantity dispute is your own appeals process, not HarvestLock's.
      </p>

      {boundToLot && (
        <>
          <label htmlFor="intake-lot">Intake lot</label>
          {lots.length === 0 ? (
            <p className="pending-summary" role="status">
              No recorded intake lots are available. Record one in the intake form before confirming delivery.
            </p>
          ) : (
            <select
              id="intake-lot"
              value={selectedLotId}
              onChange={(e) => setSelectedLotId(e.target.value)}
            >
              {lots.map((lot) => (
                <option key={lot.id} value={lot.id}>
                  {lot.id} — {lot.crop}, grade {lot.gradeIndex}, {lot.weightKg} kg
                  {lot.boundContractId ? " (bound)" : ""}
                </option>
              ))}
            </select>
          )}
        </>
      )}

      <label htmlFor="delivered-quantity">Delivered quantity</label>
      <input
        id="delivered-quantity"
        type="number"
        min={0}
        value={boundToLot ? selectedLot?.weightKg ?? "" : deliveredQuantity}
        readOnly={boundToLot}
        aria-invalid={!quantityValid}
        onChange={(e) => {
          if (!boundToLot) setDeliveredQuantity(e.target.value);
        }}
      />

      <label htmlFor="grade-index">Grade</label>
      <select
        id="grade-index"
        value={effectiveGrade}
        disabled={boundToLot}
        onChange={(e) => {
          if (!boundToLot) setGradeIndex(Number(e.target.value));
        }}
      >
        {gradePriceBps.map((bps, i) => (
          <option key={i} value={i}>
            {formatGradeLabel(i, bps)}
          </option>
        ))}
      </select>

      {submitError && <div className="error-banner" role="alert">{submitError}</div>}
      {quantityError && <div className="error-banner" role="alert">{quantityError}</div>}
      {gradeError && <div className="error-banner" role="alert">{gradeError}</div>}

      <button type="submit" disabled={submitting || !canSubmit} aria-busy={submitting}>
        {submitting ? "Confirming…" : "Confirm delivery"}
      </button>
    </form>
  );
}
