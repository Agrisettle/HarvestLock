# coop-pwa

HarvestLock's cooperative-facing dashboard. React + Vite + TypeScript.
Look up a commitment by contract ID, or pick one from the cached list, see
its status and advance-tranche claim windows straight from chain, and —
if a connected wallet matches the commitment's cooperative — claim an open
advance tranche, with the app shell installable and loadable offline and
a queue for claims that can't reach the network (see below). No auth yet
— deliberately deferred, see below.

Note what this app is *not*, even once it's further along: individual
farmers never get an app. They get SMS (and eventually USSD) only — PRD
§13 (P3) and §16.1 (shared handsets) both rule out an app for that user.
This dashboard is for cooperative staff, not farmers.

## Setup

```
npm install
cp .env.example .env   # only needed if the API isn't on localhost:3000
npm run dev
```

Needs `api/` running (`cd ../api && npm run dev`) and reachable at
`VITE_API_URL` (defaults to `http://localhost:3000`).

## What's real vs. deferred

**Real**: the whole read path. `GET /commitments` (cached list) and
`GET /commitments/:contractId` (live chain read) from the API, rendered
as a list + detail view. Verified in a real browser (Playwright, used
once for this check and removed afterward — not a project dependency)
against the live API and live testnet data on 1 Sept 2026: a real cached
commitment rendered in the list, clicking it loaded live on-chain data
(buyer/cooperative/warehouse addresses, tranche bps, claim deadlines,
claimed/expired state) with zero console errors.

**A real bug that check caught**: the API had no CORS headers, so the
browser silently blocked every cross-origin fetch — invisible to `curl`
(which doesn't enforce CORS), only visible from an actual browser. Fixed
by adding `@fastify/cors` to `api/src/server.ts` (`origin: true` —
appropriate for now since there's no auth to protect; revisit if that
changes). This is exactly why "start the dev server and check it in a
browser" matters more than typecheck/build passing.

**Automated tests** (`npm test`, vitest + Testing Library, added 1 Sept
2026): `StatusBadge`, `CommitmentDetail`'s formatting logic (bps-to-
percentage, the deadline-0 special case, claim state), and `App`'s
fetch-mocked list/detail/error flows. Fetch is mocked at the network
boundary here — a different kind of mock than `api/`'s "no mocks"
testnet suite; the real integration is what the browser check above
already verified, these check this app's own rendering logic. Two real
environment issues found and fixed while setting this up: the default
vitest forks pool hangs on this machine (`pool: "threads"` in
`vitest.config.ts` fixes it), and Testing Library's automatic DOM
cleanup between tests needs vitest's global test APIs, which this
project doesn't use — needs an explicit `afterEach(cleanup)` instead
(`src/test-setup.ts`), found via a genuinely confusing failure (a count
assertion off by exactly 2x) before it was added.

**Claim-advance write action** (`src/wallet.ts`, `src/App.tsx`, added 2 Sept
2026): the app's first write. Build → Freighter signs → submit → refresh,
same shape every write in this project follows, now running client-side.
Freighter is explicitly a testnet/MVP stand-in, not the real auth model —
PRD §4.6 rules out seed-phrase wallets for cooperative users. **What's
verified and what isn't**: the API calls (build/submit) and the component
logic (button gating, error handling, the full flow with fetch and wallet
both mocked) are tested — 13 tests. What's **not** independently verified
in this session: signing against a real, installed Freighter extension —
this sandboxed environment has no way to install and drive a real browser
extension with a real funded account. A genuinely real finding *did* come
from a real browser, though: with no Freighter extension present at all
(the exact case a first-time visitor hits), `requestAccess()` neither
resolves nor rejects, it hangs forever — fixed with a timeout wrapper
around every Freighter call, see `wallet.ts`. Manual QA with a real
Freighter install is still a real gap before calling this fully proven.

The claim flow now follows a `202 PENDING` submit through
`GET /transactions/:hash` before refreshing chain state (`src/api.ts`), and
the offline queue is only used for failures before a successful submit.
QA write-ups and the remaining real-extension checklist are in
`docs/qa/issue-52-claim-advance-1.md` and
`docs/qa/issue-53-claim-advance-2.md`.

**Cancel this commitment** (`src/components/CancelSection.tsx`, added
2 Sept 2026, later same day): the staged multi-party propose/sign/finalize
UX for `cancel()` — see `api/HANDOFF.md`. Either party (buyer or
cooperative) can propose; if the *other* party is connected, they see
"approve cancellation," which signs their own Soroban auth entry via
Freighter's `signAuthEntry` (a new `wallet.ts` export, distinct from
`signTransactionXdr` — this signs one auth entry, not a whole
transaction). Once both sides have acted, the proposer sees "finalize
cancellation," which classically signs the ready XDR and submits through
the same `submitTx` every other write uses. Polls the active proposal
every 10s while waiting on the other party, stops once it's this
viewer's own turn to act. Rendered inside `CommitmentDetail` for any
cancellable status (`Draft` through `ReadyForDelivery`, matching
`lib.rs`'s reachable range) when the connected wallet is a party to the
commitment; hidden otherwise. Identical to `buyer-app`'s copy of this
component — same small-duplication call as `wallet.ts`/`api.ts` across
the two apps already made, not a shared package. 7 new component tests
cover all three roles (proposer waiting, approver signing, proposer
finalizing) plus a rejected-signature error path. Same honesty note as
the claim-advance action above: no real, installed Freighter extension
exists in this environment, so `signAuthEntry`'s actual on-extension
behavior hasn't been manually verified — the API side of this flow *has*
been verified live end to end (see `api/HANDOFF.md`).

**Propose reassignment** (`src/components/ReassignBuyerSection.tsx`,
added 3 Sept 2026): the same staged propose/sign/finalize shape as
`CancelSection.tsx`, for `reassign_buyer()` — see `api/HANDOFF.md`. Two
real differences: only the commitment's *current* buyer may propose (the
API rejects anyone else with 403, per PRD §4.8), so this app — where the
cooperative is the connected party, never the buyer — only ever sees the
*approve* side of the flow, never the propose form; and there are two
pending signers, not one (cooperative and incoming buyer). `justApproved`
is local, per-session component state that keeps a signer in the
"waiting" state after they approve, since the API's `pending_entries`
stops naming a signer once they've signed — deliberately doesn't survive
a page reload, an acknowledged gap. Identical to `buyer-app`'s copy of
this component — same small-duplication call as `CancelSection.tsx`'s.
7 new component tests, same conventions as `CancelSection.test.tsx`'s.
Same Freighter-extension honesty note as the action above applies.

**Allocation ledger** (`src/components/AllocationLedgerSection.tsx`,
added 4 Oct 2026): closes the one gap `api/HANDOFF.md`'s "next steps"
flagged as API-complete but frontend-missing (item 9) — PRD §4.8/§16.1's
per-member salted-hash allocation ledger has been live and tested at the
contract/API layer since Deployment 7, but no UI ever collected member
phone numbers/shares or displayed the recorded ledger. Unlike
`CancelSection.tsx`/`ReassignBuyerSection.tsx`, `set_allocation` needs only
the cooperative's signature, so this is a plain build → sign → submit, the
same shape as `CommitmentDetail`'s claim flow, not a multi-party
propose/sign/finalize. A recorded ledger (member hashes + shares, never a
phone number — this contract never stores one) is shown to *any* viewer
once one exists; only the form to create one is gated to the cooperative,
and only pre-`lock` (`set_allocation`'s own on-chain guard, mirrored
client-side as a UX nicety, same convention as every other action-gating
check in this app). The API's read endpoint throws (`AllocationNotSet`)
rather than returning an empty list when nothing's been recorded yet —
`api.ts`'s `getAllocationLedger` turns that specific contract error into
`null`, a real UI state, without swallowing a genuine failure the same
way. 8 new component tests; this app's own fetch-mocked test suite is
what's verified here, not a live Freighter extension (same honesty note
as the sections above) — the underlying `set_allocation` call itself was
already live-verified end to end at the API layer (`api/HANDOFF.md`'s
Deployment 7 entry).

**Offline-tolerant queue** (`src/offlineQueue.ts`, `src/components/OfflineQueueBanner.tsx`,
added 4 Sept 2026): PRD §7/§16.3's "connectivity loss at depot" edge case.
The app shell itself is now installable and precached (`vite-plugin-pwa`,
`vite.config.ts`) — the dashboard opens with no network at all, though a
freshly-viewed commitment's live data obviously still needs one; nothing
here fakes stale data as current. If a claim's *build* request can't
even reach the network (`isOfflineError` — a `fetch` `TypeError`, not a
rejection the server actually sent back), the *intent* (contract +
tranche) is queued in IndexedDB and surfaced in a banner, instead of just
failing. Deliberately **not** a pre-signed transaction queued for later,
and deliberately **not** auto-retried on a `window.addEventListener("online")`
listener — see `offlineQueue.ts`'s doc comment for why: the API's
`buildInvokeTransaction` sets a 60-second transaction timeout, nowhere
near enough to survive a real depot connectivity gap, and a queued
signature would also go stale the moment any *other* transaction moved
the source account's sequence number in the meantime. Retrying always
rebuilds fresh (a current sequence number, a fresh window) and still
needs the cooperative's own wallet to sign via Freighter — which needs
the user present regardless — so a visible "Retry" button they tap when
they believe they're reconnected is both simpler and more honest than
trying to auto-detect it. A genuine rejection on retry (not just "still
offline") removes the item from the queue and surfaces the real error,
rather than retrying forever. 5 new tests against a real (in-memory)
IndexedDB via `fake-indexeddb`, plus 2 new `App.test.tsx` scenarios
(queues on a network failure, then a successful retry clears it) —
same fetch-mocking conventions as every other write action here.

**Dispute timeline** (`src/components/EvidenceTimeline.tsx`, `src/evidence.ts`,
issue #579): in the dispute section while a commitment is `Disputed`.
After one wallet signature (good for ten minutes), the party sees chain
events, warehouse intake, the mediation thread and every party's
evidence in one list. It can add a note, a reading or a photo or
document of up to 2 MB, each signed over its SHA-256, and can correct its
own entries by superseding them. `src/evidence.ts` is byte-identical
across buyer-app, coop-pwa and warehouse-app. Every string goes through the i18n catalog (`evidence.*`). See
[`../docs/dispute-evidence.md`](../docs/dispute-evidence.md).
**FX scenario simulator** (`src/components/FxScenarioSection.tsx`,
`src/fxEstimate.ts`, issue #576): for an oracle-priced commitment, shows
what the cooperative and the buyer each get if the price asset (e.g. the
naira) moves before settlement: fixed rows for no move and ±10/30/50%,
plus a slider from -90% to +200%. It reads the commitment's own
`GET .../oracle-config` and the live `GET .../oracle-rate`, and says so
plainly when there is no live quote. Under PRD §4.2 option (b) the
cooperative is owed `denominated_amount` in the price asset whatever the
rate does; the simulator makes visible that the buyer tops up, or is
refunded, the difference against the escrowed `total_amount`.
`src/fxEstimate.ts` is a copy of buyer-app's module (same conversion as
the contract's `resolve_fx_shortfall`), and `src/fxEstimate.test.ts`
fails if the two copies ever differ, until shared packages (#584) remove
the copy. Not modelled, because the API doesn't expose them: an agreed
FX collar, a floor price, and tranches already reclaimed; the copy says
so.

**Weather and planting calendar** (`src/components/SeasonContextSection.tsx`,
`src/cropCalendar.ts`, `src/forecast.ts`, issue #578): commitments record
no crop or location, so the cooperative picks a growing zone and a crop
(saved per commitment in `localStorage`, on that device only). The
section then shows the crop's typical planting and harvest months, a
warning when the delivery deadline falls in the crop's lean period (the
months before its main harvest, when stocks are lowest), and a 16-day
rainfall outlook from Open-Meteo. The outlook is cached on every
successful read and shown from the cache offline, labelled with when it
was saved and flagged if it is over a day old; the calendar and the
warning need no network at all. Only the zone's representative point
(Kano, Abuja or Ibadan) is sent to Open-Meteo, never a farm's or a
member's location. `vercel.json`'s `/coop` CSP allows
`https://api.open-meteo.com` for this. Data sources, licences and how to
replace the indicative calendar are in
[`docs/crop-calendar.md`](../docs/crop-calendar.md).
**Mediation thread** (`src/components/MediationThread.tsx`, `src/mediation.ts`,
issue #582): inside the dispute section while a commitment is
`Disputed`, a thread where the parties post messages and settlement
offers, each signed in Freighter (`signMessage`, SEP-53), since the API
has no session to identify them. An offer either resumes the deal or
splits the remaining escrow by a percentage. Another party accepting it
stages the matching resolution, which the dispute section's existing
approve/finalize buttons complete; a split's status text says it's a
split. Every string, system events included, goes through the i18n catalog (`mediation.*`). See [`../docs/mediation.md`](../docs/mediation.md).

**Deferred, per `TASKS.md`**:
- Phone-based auth (PRD §4.6) — needs the API's identity/session model decided first. Freighter is a stand-in, not this.
- Allocation-ledger / per-member display — the API side is done (`api/HANDOFF.md`), nothing built for this frontend yet.

## A real testnet flakiness observed, not a bug — now handled

During testing, one `GET /commitments/:contractId` call failed with a
500 (`Account not found: G...` from the Stellar RPC) on an account that
had just transacted successfully seconds earlier — a transient Soroban
RPC inconsistency, not a code defect; a retry of the same request
succeeded normally. `api/`'s `simulateRead` now retries transient
failures automatically (`src/stellar/retry.ts`, added after a second,
different occurrence made this stop being speculative) — see
`api/HANDOFF.md`.

## Accessibility assertions in component tests

`src/a11y.ts` exports `expectNoA11yViolations(container)`, which runs
axe-core against a rendered component. To cover a new component, take the
`container` from the existing `render(...)` in its test and end the test
with `await expectNoA11yViolations(container);` for each state that
matters (empty, error, pending, ready). `color-contrast` is disabled
because jsdom can't compute it; contrast stays a manual and Lighthouse
check (#145, #152).

## Member payout board

Shown on a commitment to its connected cooperative wallet. Loading asks Freighter
to sign one message (no transaction); the API accepts it for 10 minutes. The last
sync, with numbers already masked, is kept in `localStorage` for offline reading.
A pending settlement batch shows an "Approve settlement payouts" button, which
sends the same cooperative signature to release that batch (#518).

## Member claim landing page

`claim.html` (built from `src/claim/`) is a separate small entry for the SMS
invite link (`/coop/claim.html?token=...`). It verifies the token through the
public claim API, shows the amount, stage and source commitment, and records
`cash_out` or `keep`. It uses system fonts, no images and no wallet SDK; the
claim route loads about 73 KB gzip in the production build. English, Hausa,
Yoruba and Igbo copy live in `src/claim/claimI18n.ts`; the non-English drafts
still need review by a native speaker.

**Android package** (#623): wrapped with Capacitor; see [ANDROID.md](./ANDROID.md).
The native bridge (`src/native.ts`) adds SMS OTP autofill and periodic
background sync on Android and is a no-op in the browser.
