import { useState } from "react";
import { disablePushNotifications, enablePushNotifications, pushSupported } from "../push";

/**
 * Issue #624: compact header control to subscribe/unsubscribe Web Push for
 * the connected party. It does not fetch on mount, so it never adds surprise
 * requests to the commitments screen.
 */
export function PushNotificationsToggle({ party }: { party: string | null }) {
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!party) return null;

  function handleToggle() {
    if (!party) return;
    setBusy(true);
    setError(null);
    const action = enabled ? disablePushNotifications(party) : enablePushNotifications(party);
    action
      .then(() => setEnabled((v) => !v))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setBusy(false));
  }

  return (
    <span className="push-toggle">
      {error && (
        <span className="error-banner" role="alert">
          {error}
        </span>
      )}
      <button
        type="button"
        className="wallet-button"
        onClick={handleToggle}
        disabled={busy}
        aria-busy={busy}
        aria-pressed={enabled}
        title={pushSupported() ? undefined : "This browser does not support push notifications"}
      >
        {busy ? "Updating…" : enabled ? "Disable notifications" : "Enable notifications"}
      </button>
    </span>
  );
}
