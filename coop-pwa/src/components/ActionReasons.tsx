import type { ActionName, ActionsState } from "../availableActions";
import { useI18n } from "../i18n";

/**
 * Explains why an action is missing, using the reason the API returned
 * (issue #607). Renders nothing until availability has loaded; if it could
 * not be loaded, says so, because every action button stays hidden then.
 */
export function ActionReasons({ state, names }: { state: ActionsState; names: ActionName[] }) {
  const { t } = useI18n();
  if (state.state === "error") {
    return (
      <p className="error-banner" role="alert">
        {t("actions.loadFailed", { message: state.message })}
      </p>
    );
  }
  if (state.state !== "ready") return null;
  const unavailable = names.filter((n) => !state.response.actions[n].allowed);
  if (unavailable.length === 0) return null;
  return (
    <details className="action-reasons" data-testid="action-reasons">
      <summary>{t("actions.whyHeading")}</summary>
      <ul>
        {unavailable.map((n) => (
          <li key={n}>
            <strong>{`${t(`actions.label.${n}`)}:`}</strong> {state.response.actions[n].reason}
          </li>
        ))}
      </ul>
    </details>
  );
}
