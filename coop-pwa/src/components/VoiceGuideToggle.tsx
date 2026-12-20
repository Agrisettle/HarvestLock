import { useI18n } from "../i18n";

/** Two independent switches for #561's voice-guided mode — see src/voiceGuide.ts. */
export function VoiceGuideToggle({
  voiceEnabled,
  iconFirst,
  onToggleVoice,
  onToggleIconFirst,
}: {
  voiceEnabled: boolean;
  iconFirst: boolean;
  onToggleVoice: (enabled: boolean) => void;
  onToggleIconFirst: (enabled: boolean) => void;
}) {
  const { t } = useI18n();

  return (
    <div className="voice-guide-toggle">
      <label>
        <input type="checkbox" checked={voiceEnabled} onChange={(e) => onToggleVoice(e.target.checked)} />
        {" "}
        {t("voice.toggleLabel")}
        {" ("}
        {voiceEnabled ? t("voice.toggleOn") : t("voice.toggleOff")}
        {")"}
      </label>
      <label>
        <input type="checkbox" checked={iconFirst} onChange={(e) => onToggleIconFirst(e.target.checked)} />
        {" "}
        {t("voice.iconLayoutLabel")}
      </label>
    </div>
  );
}
