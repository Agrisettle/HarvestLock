# buyer-app

HarvestLock's buyer/off-taker dashboard. React + Vite + TypeScript,
desktop-first — this user is at a desk on good connectivity, unlike the
cooperative side. Same data as `coop-pwa`, framed around what a buyer
actually wants to know: what's locked, what's still pending, and whether
a commitment is ready to settle — plus, now, the ability to actually lock
a Draft commitment or settle a Delivered one, when a connected wallet is
entitled to.

Eventually needs ERP integration (SAP/Oracle procurement and payables
reconciliation, PRD §16.2) once there's an institutional off-taker in the
pilot; don't build that speculatively before one exists.

## Setup

```
npm ci
cp .env.example .env   # only needed if the API isn't on localhost:3000
npm run dev
```

Needs `api/` running (`cd ../api && npm run dev`) and reachable at
`VITE_API_URL` (defaults to `http://localhost:3000`).

## Bundle-size budget

The buyer-app CI build runs `npm run check:bundle-size` after Vite builds
the app. The check adds the raw byte sizes of every generated `.js` and
`.css` file in `dist/assets/` and fails above **350,000 bytes**. It does
not include source maps, HTML, images, or compression estimates. The
budget gives the current production build (265,840 JavaScript and CSS
bytes, measured with Node 24/npm 11) about 32% headroom while making bundle growth visible
in the same CI run as the build. Update the budget only with a reviewed
reason and a new measured baseline.

## What's real vs. deferred

Same shape as `coop-pwa` (see `../coop-pwa/README.md` for the fuller
writeup of what a real-browser check catches that `curl`/build checks
don't) — the two apps intentionally duplicate this small amount of read-
only UI code rather than sharing a package, since there's no monorepo
tooling set up yet and two ~150-line apps don't justify one. Revisit that
call if a third frontend shows up needing the same thing.

**Real**: read-only lookup + list against the API, buyer-framed —
`CommitmentDetail` leads with a plain-language "what's pending" summary
(`src/components/CommitmentDetail.tsx`'s `pendingSummary()`) instead of
just the raw tranche table `coop-pwa` shows first. Verified in a real
browser against the live API and live testnet data on 1 Sept 2026.
Automated tests (`npm test`) cover `pendingSummary`'s branches and
`App`'s fetch-mocked flows, same setup as `coop-pwa` — see that app's
README for the two real environment issues found getting it working
(forks-pool hang, Testing Library cleanup needing an explicit hook).

**CommitmentList's three states** (`src/components/CommitmentList.tsx`,
18 Oct 2026): a deliberate audit of loading / failed / empty found the
weakest one was loading — `App.tsx` only mounted this component once
`listLoading` was false and `listError` was null, so the very first load
rendered a blank gap under "What you've locked" rather than a loading
state, and a failed fetch only showed a banner in the section above. The
component now owns all three: a loading message, the request's own
specific error (`api.ts` throws `${path} -> ${status}: ${body}`, not a
generic "something went wrong"), the existing empty-state copy, or the
rows. Covered by its own `CommitmentList.test.tsx` (4 tests) and
Storybook `Loading`/`Error` stories. `coop-pwa`'s identical component
still has the old shape — deliberately not touched here, since this
audit was scoped to buyer-app.

**Lock and settle write actions** (`src/wallet.ts`, `src/App.tsx`, added 2
Sept 2026): same build → Freighter signs → submit → refresh shape as
coop-pwa's claim-advance, via `primaryAction()` in `CommitmentDetail.tsx`
picking the applicable action from contract state rather than guessing
per screen. Worth knowing: `settle` has **no** `require_auth()` at all in
the contract — genuinely permissionless — so it's offered to any
connected wallet once a commitment is `Delivered`, not just the buyer;
tested explicitly with a third-party wallet address to prove that, not
just asserted. Same honesty note as coop-pwa: the API/component logic is
tested (17 tests), but no real, installed Freighter extension exists in
this environment, so actual wallet signing hasn't been manually verified
— what *was* found and fixed in a real browser is the "extension not
installed" hang (see `wallet.ts`), re-checked in this app specifically
rather than assumed to carry over from coop-pwa's identical fix.

**Create-commitment flow** (`src/components/CreateCommitmentForm.tsx`,
added 2 Sept 2026): deploy → build `initialize` → Freighter signs →
submit → load, gated behind a connected wallet (the buyer field comes
from that address, not the form). Client-side validation mirrors the
API's own `claim_window_secs` bounds and the advance-bps-sum-to-100%
rule so a bad value fails fast rather than round-tripping to find out.
This is the "real create commitment UX flow" `TASKS.md` had flagged as
unexercised by any frontend. Unlike lock/settle/claim, there wasn't even
a partial real-browser check possible for this one in this session —
the form is unreachable without a connected wallet, and no real
Freighter extension exists in this environment. What the flow's chain
operations actually do (deploy, initialize) is separately proven at the
API layer in `api/test/stellar.test.ts` against real testnet.

**Two-phase funding fields + Roles & Responsibilities consent** (same
file, added 2 Sept 2026, later same day, alongside the contract-side
default/forfeiture work — see `HarvestLock-Contracts/HANDOFF.md`): the
form now also collects `remainderWindowSecs` (default 7 days) and
`deliveryWindowSecs` (default 120 days), each validated client-side
against the same bounds `server.ts` enforces, mirroring
`claimWindowSecs`'s existing pattern. A required checkbox — "I've read
Roles & Responsibilities, including that missing the remainder-payment
deadline means an immediate, permanent bar" — blocks submission until
checked; this is enforced client-side only (the API has no way to know
whether a UI actually showed a buyer this), on the theory that *some*
disclosure gate belongs in the one flow that creates a commitment at
all, not that this one checkbox is a complete compliance story. The link
target (`site/roles.html`) is opt-in via `VITE_SITE_URL` — unset by
default, since there's no deployed site domain yet (same pattern as
`site/`'s own `useLiveStatus` hook); when unset, the checkbox label
degrades to plain, non-linked text rather than guessing a URL.

**Grade price schedule + FX/oracle fields** (same file, added
4 Oct 2026): closes a real gap flagged in `api/HANDOFF.md`'s "next
steps" — `contractedQuantity`/`gradePriceBps` (PRD §7's shortfall/grade
adjustment) and `oracleConfig` (PRD §16.3/§4.2 option (b)'s FX
conversion) had been fully built, tested, and live-verified at the
contract and API layers since Deployment 6/8/9, but no frontend ever
collected them — every commitment created through this form got
whatever the API happened to receive, which was never a real grade
schedule or FX config, regardless of how complete those features were
one layer down. The form now collects a contracted quantity, a
comma-separated grade-price schedule (defaulting to a single `10000`bps
entry — full price regardless of grade, for a deal that doesn't need a
real schedule, since `lib.rs` requires at least one entry
unconditionally), and an optional FX-conversion toggle that, left
unchecked, sends `oracleConfig: null` — exactly `lib.rs`'s documented
"a plain deal that needs no conversion" case. Validation mirrors
`server.ts`'s own guards exactly, same convention as the existing window
fields. Live-verified through the real HTTP layer in
`api/test/stellar.test.ts` (not this app directly — no Freighter
extension exists in this environment, same caveat as the rest of this
file) against Reflector's real testnet oracle; this app's own test
suite (component + integration, fetch-mocked) covers the new fields'
validation and that they reach `buildInitializeTx` correctly.

**Cancel this commitment** (`src/components/CancelSection.tsx`, added
2 Sept 2026, later same day again): the staged multi-party
propose/sign/finalize UX for `cancel()` — see `api/HANDOFF.md`. Either
party (buyer or cooperative) can propose; if the *other* party is
connected, they see "approve cancellation," which signs their own
Soroban auth entry via Freighter's `signAuthEntry` (a new `wallet.ts`
export, distinct from `signTransactionXdr` — this signs one auth entry,
not a whole transaction). Once both sides have acted, the proposer sees
"finalize cancellation," which classically signs the ready XDR and
submits through the same `submitTx` every other write uses. Polls the
active proposal every 10s while waiting on the other party, stops once
it's this viewer's own turn to act. Rendered inside `CommitmentDetail`
for any cancellable status (`Draft` through `ReadyForDelivery`, matching
`lib.rs`'s reachable range) when the connected wallet is a party to the
commitment; hidden otherwise. 7 new component tests (mocked wallet +
fetch, same conventions as the rest of this app) cover all three roles
(proposer waiting, approver signing, proposer finalizing) plus a
rejected-signature error path. Same honesty note as every other write
action here: no real, installed Freighter extension exists in this
environment, so `signAuthEntry`'s actual on-extension behavior hasn't
been manually verified, only the component logic against a mocked one —
the API side of this flow *has* been verified live end to end (see
`api/HANDOFF.md`).

**Propose reassignment** (`src/components/ReassignBuyerSection.tsx`,
added 3 Sept 2026): the same staged propose/sign/finalize shape as
`CancelSection.tsx`, for `reassign_buyer()` — see `api/HANDOFF.md`. Two
real differences: only the commitment's *current* buyer may propose (the
API rejects anyone else with 403, per PRD §4.8 framing reassignment as
the outgoing buyer's own decision), so the propose step here is a form
collecting the new buyer's address rather than a bare button; and there
are two pending signers, not one — the cooperative and the incoming
buyer. The incoming buyer isn't a party to the commitment at all until
they view it with a pending proposal — they're identified purely by
appearing in the fetched proposal's `pending_entries`, which stops
naming them the moment they've signed (the API only lists still-unsigned
entries). `justApproved` is local, per-session component state that
keeps a signer in the "waiting" state after they act without needing the
server to remember who they were; this deliberately doesn't survive a
page reload — an acknowledged gap, not an oversight. Rendered inside
`CommitmentDetail` for any reassignable status (same range as `cancel`'s)
when the connected wallet is the current buyer or a pending signer;
hidden otherwise. 7 new component tests, same conventions as
`CancelSection.test.tsx`'s. Same Freighter-extension honesty note as
every write action here applies — see above.

**FX estimate as a range** (`src/components/FxEstimateSection.tsx`,
`src/fxEstimate.ts`, issue #8): PRD §4.2's must-have "Reflector FX
display as a range, labelled an estimate". For an oracle-configured
commitment, the detail view reads `GET .../oracle-config` and the live
`GET .../oracle-rate`. It shows what `denominated_amount` converts to in
the settlement token as a ±5% range, labelled "Estimate, not a quote".
The midpoint uses the contract's own `resolve_fx_shortfall` formula
(integer math, Reflector `decimals = 14`), unit-tested against the
contract doc comment's worked example. The band is a fixed display
choice, not a forecast: the API exposes no quote history to derive one
from, and the copy says the real rate can land outside it. Before
delivery it assumes full delivery at the top grade; once `Delivered` it
uses the real `settlement_bps`; once `fx_resolved` it shows the real
on-chain figure (and any shortfall) instead of an estimate. A stale or
missing quote shows why there's no estimate rather than a number. Plain
deals render nothing. The create form can't quote anything yet (the rate
route is per-commitment), so its FX group explains the exposure and
points to the estimate on the new commitment's page. Checked in a real
headless Chromium against mocked API responses, not against live
Reflector.

**Dispute timeline** (`src/components/EvidenceTimeline.tsx`, `src/evidence.ts`,
issue #579): in the dispute section while a commitment is `Disputed`.
After one wallet signature (good for ten minutes), the party sees chain
events, warehouse intake, the mediation thread and every party's
evidence in one list. It can add a note, a reading or a photo or
document of up to 2 MB, each signed over its SHA-256, and can correct its
own entries by superseding them. `src/evidence.ts` is byte-identical
across buyer-app, coop-pwa and warehouse-app. See
[`../docs/dispute-evidence.md`](../docs/dispute-evidence.md).
**FX scenario simulator** (`src/components/FxScenarioSimulator.tsx`,
`fxScenario` in `src/fxEstimate.ts`, issue #576): under the FX estimate,
a table of what each party gets with no move and with the price asset
±10/30/50% against the settlement token, plus a slider (-90% to +200%)
for any other move. The cooperative's amount in the price asset is fixed
(PRD §4.2 option (b)); the buyer's total, and the top-up or refund
against the escrowed `total_amount`, move with the rate. The scenario
rate goes through `fxEstimate`'s own conversion, so the simulator and
the estimate can't disagree. The slider sits outside the estimate's live
region, so moving it doesn't re-announce the whole estimate. Not
modelled, because the API doesn't expose them: an agreed FX collar
(`fx_floor`/`fx_cap`), a floor price, and tranches the buyer already
reclaimed; each can only shrink a top-up, and the copy says so.
coop-pwa shows the same figures from a checked copy of `fxEstimate.ts`.
**Mediation thread** (`src/components/MediationThread.tsx`, `src/mediation.ts`,
issue #582): inside the dispute section while a commitment is
`Disputed`, a thread where the parties post messages and settlement
offers, each signed in Freighter (`signMessage`, SEP-53), since the API
has no session to identify them. An offer either resumes the deal or
splits the remaining escrow by a percentage. Another party accepting it
stages the matching resolution, which the dispute section's existing
approve/finalize buttons complete; a split's status text says it's a
split. See [`../docs/mediation.md`](../docs/mediation.md).

**Accessibility pass** (issue #9, alongside coop-pwa and warehouse-app):
skip-to-content link matching `site/`'s, `<main>` focusable as its
target, `role="alert"`/`role="status"` on every error, loading and
"waiting for the other party" message, list semantics fixed on the
commitment list, and heading levels that no longer skip from h1 to h3.
Verified in real headless Chromium, not just jsdom: a keyboard tab-through
of the list, detail and create-form views (every stop shows a focus
ring), and axe-core's WCAG 2.0/2.1 A+AA and best-practice rules including
rendered colour contrast, 0 violations. Wallet-gated controls were
reached by stubbing Freighter's page messaging, which never signs
anything and doesn't replace the manual Freighter QA issues. `axe-core`
is now a dev dependency here too, as in the other two apps.

**Dispute approve/finalize QA** (issues #50/#51): `DisputeSection` now
follows a `202 PENDING` finalize submit through `GET /transactions/:hash`
and sequences its 10 s proposal poll against signature POSTs, so a stale
GET can't re-offer an already-signed auth entry. Write-ups and the remaining
real-extension checklist are in `docs/qa/issue-50-approve-dispute-resolution.md`
and `docs/qa/issue-51-finalize-dispute-resolution.md`.

**Deferred**: auth, ERP integration (see above) — neither exists yet,
don't assume it does.

**Over-delivery offers** (#621, `src/components/OverDeliveryOfferSection.tsx`):
a buyer viewing a `Delivered` commitment sees any pending first-refusal offer
on surplus quantity. Accepting calls the API to build the top-up XDR, signs it
with the buyer's wallet, and submits it; declining records the refusal.
Expired offers are read-only and their Accept button is disabled. Verified by
`OverDeliveryOfferSection.test.tsx` and `overDelivery.test.ts`.

**Web Push** (#624, `src/push.ts`, `src/components/PushNotificationsToggle.tsx`):
the header offers subscribe/unsubscribe; the subscription is registered with
the API and the browser is unsubscribed after the server record is removed.
Preferences live on the API and are checked per event. The generated service
worker imports `public/push-sw.js` to show notifications.
