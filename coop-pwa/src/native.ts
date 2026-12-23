import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";

/**
 * Issue #623: bridge between the shared coop PWA code and the two Android
 * native plugins. Everything degrades to a no-op on the web, so the same
 * bundle runs unchanged in a browser and inside the Capacitor wrapper.
 */

export interface SmsOtpAutofillPlugin {
  isAvailable(): Promise<{ available: boolean }>;
  start(opts: { otpLength: number }): Promise<void>;
  stop(): Promise<void>;
  addListener(eventName: "otpReceived", listener: (event: { code?: string }) => void): Promise<PluginListenerHandle>;
}

export interface BackgroundSyncPlugin {
  schedule(opts: { intervalMinutes: number }): Promise<void>;
  cancel(): Promise<void>;
}

const SmsOtpAutofill = registerPlugin<SmsOtpAutofillPlugin>("SmsOtpAutofill");
const BackgroundSync = registerPlugin<BackgroundSyncPlugin>("BackgroundSync");

export function isNativeAndroid(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
}

/**
 * Starts listening for an incoming 6-digit OTP SMS on Android. Returns a
 * stop function; on the web it is a no-op that resolves immediately.
 */
export async function startSmsOtpAutofill(
  onOtp: (code: string) => void,
  otpLength = 6,
): Promise<() => void> {
  if (!isNativeAndroid()) return () => {};
  const { available } = await SmsOtpAutofill.isAvailable();
  if (!available) return () => {};
  await SmsOtpAutofill.start({ otpLength });
  const forward = (code: string) => {
    if (new RegExp(`^\\d{${otpLength}}$`).test(code)) onOtp(code);
  };
  const listener = await SmsOtpAutofill.addListener("otpReceived", (event: { code?: string }) => {
    if (typeof event.code === "string") forward(event.code);
  });
  return () => {
    listener.remove();
    void SmsOtpAutofill.stop();
  };
}

export async function enableBackgroundSync(intervalMinutes = 15): Promise<boolean> {
  if (!isNativeAndroid()) return false;
  const interval = Math.max(15, Math.round(intervalMinutes));
  await BackgroundSync.schedule({ intervalMinutes: interval });
  return true;
}

export async function disableBackgroundSync(): Promise<void> {
  if (!isNativeAndroid()) return;
  await BackgroundSync.cancel();
}
