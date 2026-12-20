/**
 * Voice-guided / icon-first mode for low-literacy cooperative users
 * (#561). Audio prompts are plain static files under public/audio/
 * (see docs/voice-prompts.md for the file layout and size budget) --
 * already offline-cached because vite.config.ts's VitePWA workbox
 * globPatterns precaches every built .wav/.mp3 asset alongside the rest
 * of the app shell, the same mechanism that makes the dashboard itself
 * loadable offline. No separate Cache API bookkeeping is needed here.
 *
 * Two independent, persisted toggles: voice guide (tap-to-hear audio)
 * and icon-first layout (larger icon-led controls) -- a user who reads
 * fine but prefers bigger touch targets can enable one without the
 * other.
 */

import { type Locale } from "./i18n";

export type VoicePromptKey = "nav-dashboard" | "action-claim" | "action-accept-terms" | "status-queued" | "amount-hear";

const BASE_URL = import.meta.env.BASE_URL;

export function voicePromptUrl(locale: Locale, key: VoicePromptKey): string {
  // ha/yo/ig/en are the only recorded locales (#561's scope) -- any other
  // locale value falls back to English audio, same fallback-by-key
  // pattern as the text catalogs in src/i18n.
  const dir = locale === "en" || locale === "ha" || locale === "yo" || locale === "ig" ? locale : "en";
  return `${BASE_URL}audio/${dir}/${key}.wav`;
}

export const VOICE_MODE_STORAGE_KEY = "harvestlock.voiceGuide.enabled";
export const ICON_LAYOUT_STORAGE_KEY = "harvestlock.voiceGuide.iconFirst";

function readStoredFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "true";
  } catch {
    return false;
  }
}

function writeStoredFlag(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // In-memory state for this session still works without storage.
  }
}

export function readVoiceModeEnabled(): boolean {
  return readStoredFlag(VOICE_MODE_STORAGE_KEY);
}

export function writeVoiceModeEnabled(enabled: boolean): void {
  writeStoredFlag(VOICE_MODE_STORAGE_KEY, enabled);
}

export function readIconFirstLayout(): boolean {
  return readStoredFlag(ICON_LAYOUT_STORAGE_KEY);
}

export function writeIconFirstLayout(enabled: boolean): void {
  writeStoredFlag(ICON_LAYOUT_STORAGE_KEY, enabled);
}

/**
 * Plays a prompt and resolves once playback starts (not once it ends --
 * callers that show a "Playing…" state drive it off the audio element's
 * own events, this just reports whether play() itself succeeded).
 * Rejects (callers show `voice.unavailable`) only when the browser
 * refuses outright -- e.g. autoplay policy before any user gesture, or
 * the asset genuinely isn't in cache and there's no network either.
 */
export async function playVoicePrompt(locale: Locale, key: VoicePromptKey): Promise<HTMLAudioElement> {
  const audio = new Audio(voicePromptUrl(locale, key));
  await audio.play();
  return audio;
}
