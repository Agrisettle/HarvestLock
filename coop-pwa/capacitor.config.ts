import type { CapacitorConfig } from "@capacitor/cli";

/**
 * Issue #623: Capacitor wrapper for the cooperative PWA. The Android app
 * loads the same built web bundle as the PWA (`dist/`), so there is one
 * codebase; the native plugins only add Android-side capabilities (SMS OTP
 * autofill and periodic background sync).
 */
const config: CapacitorConfig = {
  appId: "com.harvestlock.coop",
  appName: "HarvestLock Coop",
  webDir: "dist",
  server: {
    androidScheme: "https",
  },
  plugins: {
    SmsOtpAutofill: {
      // Matches the 6-digit OTP codes the API issues; used by the native
      // SMS Retriever / autofill implementation to pick the right message.
      otpLength: 6,
    },
    BackgroundSync: {
      // Minimum interval the native plugin honours between sync attempts.
      minimumIntervalMinutes: 15,
    },
  },
};

export default config;
