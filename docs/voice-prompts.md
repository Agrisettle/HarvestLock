# Voice prompts for voice-guided mode (#561)

`coop-pwa`'s voice-guided mode (`src/voiceGuide.ts`) plays short recorded
prompts so a cooperative member who reads little or no English, or does
not read at all, can still use the app. This PR ships the full plumbing
— the toggle, tap-to-hear wiring, offline caching, and the icon-first
layout — with placeholder silent audio files, because real recordings in
Hausa, Yorùbá and Igbo need a human voice and are out of scope for a code
change. This file is where those recordings get dropped in.

## File layout

```
coop-pwa/public/audio/<locale>/<prompt-key>.wav
```

`<locale>` is one of `en`, `ha`, `yo`, `ig` — the same four locales
`src/i18n` already supports. `<prompt-key>` is one of the values in
`VoicePromptKey` (`src/voiceGuide.ts`):

- `nav-dashboard` — "This is your cooperative dashboard."
- `action-claim` — "Claim this advance."
- `action-accept-terms` — "Accept the terms for this commitment."
- `status-queued` — "This action is waiting to sync."
- `amount-hear` — read out an amount (used by `TapToHear`).

Adding a new prompt: add its key to `VoicePromptKey`, drop a `.wav`/`.mp3`
per locale at the path above, and wrap the relevant UI in `<TapToHear
promptKey="..." ...>`.

## Format and size budget

- `.wav` or `.mp3`, mono, a low sample rate (8–16 kHz) is plenty for
  spoken prompts and keeps files small.
- **Under 1 MB per language, total** (acceptance criterion). A few
  seconds of compressed speech per prompt is well inside that even with
  a dozen prompts; the placeholder set in this PR is ~44 KB per locale.
- Files are precached for offline use automatically: `vite.config.ts`'s
  `VitePWA` workbox config globs `**/*.{js,css,html,png,svg,wav,mp3}`, so
  any file placed under `public/audio/` is bundled into the generated
  service worker's precache the same way the rest of the app shell is —
  no separate Cache API code needed.

## What this PR does not include

- Real recordings (needs a human voice, not something this change can
  produce).
- A usability test with low-literacy users (acceptance criterion in
  issue #561) — that's a follow-up once real recordings exist; see the
  PR description.
