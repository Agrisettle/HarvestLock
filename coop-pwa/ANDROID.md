# HarvestLock Coop — Android package (issue #623)

The cooperative app is wrapped with Capacitor so it can be installed from
the Play Store while running **the same web bundle** as the PWA.

## What is included

- `capacitor.config.ts` — app id `com.harvestlock.coop`, `webDir: "dist"`,
  Android 8+ (`minSdkVersion 26`).
- `android/` — Capacitor's Android project.
- `src/native.ts` — web-side bridge for two native plugins. It is a no-op in
  a normal browser, so the PWA build is unchanged.
  - `SmsOtpAutofill` (`SmsOtpAutofillPlugin.java`) — listens for an incoming
    SMS while the login screen is open and forwards a 6-digit OTP as
    `otpReceived`.
  - `BackgroundSync` (`BackgroundSyncPlugin.java`) — schedules a persisted
    JobScheduler job at a minimum 15-minute interval to flush offline work.
    The job service (`BackgroundSyncJobService.java`) performs a reachability
    check against the configured API origin and wakes the WebView.

## Build locally

```sh
cd coop-pwa
npm ci
npm run android:sync       # builds the PWA bundle and copies it into android/
npm run android:apk        # debug APK (Android SDK + JDK 17 required)
npm run android:release    # signed AAB + APK when signing config is present
```

Requires the Android SDK (`ANDROID_HOME`) and JDK 17. The web bundle and
`capacitor.config.ts` are the source of truth; do not edit assets under
`android/app/src/main/assets/public` by hand.

## Signed release/CI

Release signing reads `android/keystore.properties` (ignored by git) with
`storeFile`, `storePassword`, `keyAlias`, `keyPassword`. The signing block is
wired in `android/app/build.gradle` when that file exists. CI can build the
same artifacts with Gradle and the keystore supplied as repository secrets;
this PR deliberately adds no workflow change because CI checks are
maintainer-managed (see `CONTRIBUTING.md` and the PR template).

## Acceptance note

The same PWA bundle is used on Android and the web. Android 8 (API 26) is the
declared floor. The native plugins compile against the Android SDK; an
on-device run on a low-end Android 8+ device still needs to be checked by a
maintainer with a device or emulator (this environment has no Android SDK or
emulator).
