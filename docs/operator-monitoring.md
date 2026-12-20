# Operator monitoring, drought exposure, early warning, and dispute SLAs

Covers issues #573, #574, #575, and #581.

## Regional drought exposure (#573)

- **Data source & licence:** UCSB Climate Hazards Center CHIRPS v2.0
  rainfall anomaly data (CC0 / Public Domain).
- **Routes:** `POST /operator/drought/anomalies` ingests CHIRPS-format
  CSV (`region_code,region_name,period,rainfall_mm,baseline_mm`);
  `GET /operator/drought/exposure` maps active commitments to the latest
  regional anomaly and flags alerts when `anomalyPct <= -25`.

## Early-warning default monitor (#574)

- **Signals & weights (`api/src/earlyWarning.ts`):**
  - Missed checkpoint: `+35`
  - Unacknowledged messages: `+10` each (capped at `+20`)
  - Drought anomaly: `+25` (`severe`) or `+15` (`high`)
  - Prior defaults: `+10` each (capped at `+20`)
  - Active dispute: `+15`
- **Routes:** `GET /operator/early-warning` returns the weekly digest;
  `POST /operator/early-warning/outcomes` records settled/defaulted
  outcomes and computes precision/recall feedback.

## PRD success metrics (#575)

- `GET /operator/metrics` computes all pilot metrics defined in
  `docs/PRD.md` (contracts completed end-to-end, on-time delivery rate,
  advances disbursed, member payout coverage, dispute rate, non-escalation
  share, voucher vs cash split, voucher redemption rate).

## Dispute SLA timers (#581)

- Stage SLAs: `response` (24h), `evidence` (72h), `ruling` (7d), with
  reminders 6h before `due_at_ms`.
- Timers are stored in `dispute_sla_timers` (migration 021) with
  explicit millisecond timestamps so they survive restarts.
