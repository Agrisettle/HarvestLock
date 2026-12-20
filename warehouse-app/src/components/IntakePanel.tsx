import { useCallback, useEffect, useState } from "react";
import type { LotIntakeRequest } from "../api";
import {
  enqueueLotIntake,
  listPendingIntakes,
  syncPendingLots,
  type PendingLotIntake,
  type SyncResult,
} from "../offlineIntake";
import { IntakeForm } from "./IntakeForm";

/**
 * Offline lot intake workspace (#533): the form queues into IndexedDB and
 * this panel shows pending items, sync results and conflicts.
 */
export function IntakePanel() {
  const [queue, setQueue] = useState<PendingLotIntake[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<Array<{ idempotencyKey: string; error: string }>>([]);

  const refreshQueue = useCallback(async () => {
    try {
      setQueue(await listPendingIntakes());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refreshQueue();
  }, [refreshQueue]);

  const runSync = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const result: SyncResult = await syncPendingLots();
      setConflicts(result.conflicts);
      if (result.synced.length > 0) {
        setSyncMessage(`Synced ${result.synced.length} lot${result.synced.length === 1 ? "" : "s"}: ${result.synced.map((l) => l.id).join(", ")}`);
      } else if (!result.offline && result.conflicts.length === 0) {
        setSyncMessage("Queue is empty.");
      } else if (result.offline) {
        setSyncMessage("Still offline. Queued intakes wait for the next sync.");
      } else {
        setSyncMessage(null);
      }
      if (result.offline) setError("No connection. Queued intakes stay saved on this device.");
      await refreshQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [refreshQueue]);

  const handleSubmit = useCallback(
    async (payload: LotIntakeRequest) => {
      setError(null);
      setSyncMessage(null);
      try {
        await enqueueLotIntake(payload);
        await refreshQueue();
        await runSync();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [refreshQueue, runSync],
  );

  const pendingCount = queue.filter((q) => q.status === "pending").length;

  return (
    <section className="intake-panel" aria-label="Offline lot intake">
      <IntakeForm onSubmit={handleSubmit} submitting={busy} submitError={null} />

      <div className="intake-queue" aria-label="Sync queue">
        <div className="detail-header">
          <h3>Queued intakes ({pendingCount})</h3>
          <button type="button" onClick={() => void runSync()} disabled={busy}>
            {busy ? "Syncing…" : "Sync queued intakes"}
          </button>
        </div>
        {syncMessage && <p role="status">{syncMessage}</p>}
        {error && <div className="error-banner" role="alert">{error}</div>}
        {conflicts.length > 0 && (
          <div className="error-banner" role="alert">
            <strong>Sync conflicts</strong>
            <ul>
              {conflicts.map((c) => (
                <li key={c.idempotencyKey}>{c.error}</li>
              ))}
            </ul>
          </div>
        )}
        {queue.length === 0 ? (
          <p className="pending-summary">No intakes waiting to sync.</p>
        ) : (
          <ul>
            {queue.map((item) => (
              <li key={item.idempotencyKey}>
                {item.payload.crop} ·{" "}
                {item.payload.bagWeightsKg
                  ? `${item.payload.bagWeightsKg.length} bags`
                  : `${item.payload.batchWeightKg ?? item.payload.weightKg} kg`}{" "}
                · {item.status === "conflict" ? `conflict: ${item.conflict}` : "waiting to sync"}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
