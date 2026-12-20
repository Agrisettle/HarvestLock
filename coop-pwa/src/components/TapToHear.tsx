import { useState } from "react";
import { useI18n } from "../i18n";
import { playVoicePrompt, type VoicePromptKey } from "../voiceGuide";

/**
 * Wraps any amount/status display with a tap-to-hear control when voice
 * mode is on (#561). When `iconFirst` is also on, the wrapped content is
 * rendered larger and the control gets an icon-led label instead of
 * text-only, matching the "large icon-first layout toggle" scope item.
 * Renders children unchanged when voice mode is off, so call sites can
 * wrap freely without a conditional at every use.
 */
export function TapToHear({
  promptKey,
  voiceEnabled,
  iconFirst,
  children,
}: {
  promptKey: VoicePromptKey;
  voiceEnabled: boolean;
  iconFirst: boolean;
  children: React.ReactNode;
}) {
  const { t, locale } = useI18n();
  const [playing, setPlaying] = useState(false);
  const [unavailable, setUnavailable] = useState(false);

  if (!voiceEnabled) return <>{children}</>;

  async function handlePlay() {
    setUnavailable(false);
    setPlaying(true);
    try {
      const audio = await playVoicePrompt(locale, promptKey);
      audio.addEventListener("ended", () => setPlaying(false));
    } catch {
      setPlaying(false);
      setUnavailable(true);
    }
  }

  return (
    <span className={iconFirst ? "tap-to-hear tap-to-hear-icon-first" : "tap-to-hear"}>
      {children}
      <button
        type="button"
        className="tap-to-hear-button"
        onClick={() => void handlePlay()}
        aria-busy={playing}
        aria-label={t("voice.tapToHear")}
      >
        {iconFirst ? "🔊" : playing ? t("voice.playing") : t("voice.tapToHear")}
      </button>
      {unavailable && <span className="tap-to-hear-unavailable">{t("voice.unavailable")}</span>}
    </span>
  );
}
