import type { QueuedSignedAction } from "../signedActionQueue";
import { useI18n } from "../i18n";
import { AddressChip } from "./AddressChip";

/**
 * Generic counterpart to OfflineQueueBanner (#560) — surfaces every
 * queued, sent, failed and expired signed action, not just claims.
 */
export function SignedActionQueueBanner({
  queuedActions,
  onRetry,
  onDismiss,
}: {
  queuedActions: QueuedSignedAction[];
  onRetry: (action: QueuedSignedAction) => void;
  onDismiss: (action: QueuedSignedAction) => void;
}) {
  const { t, tPlural } = useI18n();

  if (queuedActions.length === 0) return null;

  return (
    <div className="signed-action-queue-banner" role="status">
      <p>{tPlural("offline.actionsSummary", queuedActions.length)}</p>
      <ul className="offline-queue-list">
        {queuedActions.map((action) => (
          <li key={action.id}>
            <span className="offline-queue-item-label">
              {t(`offline.actionKind.${action.kind}`)}
              {" — "}
              <AddressChip address={action.contractId} />
              {" — "}
              {t(`offline.actionStatus.${action.status}`)}
            </span>
            {action.status !== "sending" && (
              <button type="button" className="action-button secondary" onClick={() => onRetry(action)}>
                {action.status === "expired" ? t("offline.actionRebuild") : t("offline.actionRetry")}
              </button>
            )}
            {action.status === "failed" && (
              <button type="button" className="action-button secondary" onClick={() => onDismiss(action)}>
                {t("offline.actionDismiss")}
              </button>
            )}
            {action.lastError && (
              <div className="error-banner" role="alert">
                {action.lastError}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
