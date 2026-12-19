# Impact statistics: method (issue #577)

The public site's "By the numbers" section reads the API's `GET /stats`
(`api/src/stats.ts`). Every figure there links to its heading below. If
you change how a figure is computed, change this file in the same PR.

## Where the numbers come from

- **Which commitments.** Every row in the API's `commitments` table: each
  commitment the API has deployed, initialized or read. A commitment
  deployed and driven entirely outside this API isn't counted.
- **Which state.** For each of them, the API reads the contract's live
  `get_commitment` on-chain, not the cached `status` column. A commitment
  whose read fails in a run is still in the total and the committed
  volume (both fixed at `initialize`), but not in any status count or
  payment. The section says how many weren't readable.
- **How often.** At most once a day. The first `GET /stats` after the
  figures turn 24 hours old recomputes them. If that recompute fails, the
  previous figures keep being served with their own, older "Updated" time.
- **Which network.** One API instance serves one network
  (`STELLAR_NETWORK_PASSPHRASE`), and every response names it. The site
  shows the testnet API's figures under Testnet and the mainnet API's
  under Mainnet, and refuses a response for the other network. Testnet
  figures are test money.

## Commitments

All known commitments, split by live on-chain status:

- **active:** Draft, Locked, InTransit, Delivered or Disputed;
- **settled:** Settled;
- **ended:** Cancelled, Defaulted or Forfeited.

A status this API doesn't know yet is counted as unreadable rather than
guessed.

## Volume committed

The sum of `total_amount` over all known commitments, per settlement
token. Amounts in different tokens are never added together. The site
shows each token's contract address, shortened.

## Paid to cooperatives

Per settlement token, what the contract's own state says the cooperative
has been paid:

- **Settled:** the settlement figure. That is `fx_adjusted_total` when
  the FX conversion ran, otherwise `total_amount × settlement_bps ÷ 10,000`.
  This already includes the advances paid earlier (`settle` pays the
  remainder), so they aren't added again.
- **Not settled:** the advance tranches claimed so far
  (`total_amount × advanceN_bps ÷ 10,000` for each claimed tranche).

This is the contract's computed figure, not a sum of token transfers.
Two known differences:

- A member pool withheld at settlement, if configured, is counted here,
  not under members.
- A settlement held by the depeg circuit breaker is counted once the
  commitment reaches Settled.

## Paid to member farmers

Not tracked yet. Payouts from a cooperative to its members go through
the Stellar Disbursement Platform
([`sdp-integration-plan.md`](./sdp-integration-plan.md)). The API's
payout ledger (`payouts`, migration 016) exists, but `SDP_MODE=live` is
refused until the SDP client (#517) is merged. Until then its rows are
sandbox payments or cash records, and counting them as farmers paid
would overstate the figure. The API returns `null` here, never `0`, and
the site says "Not tracked yet". Once live payouts run, this becomes the
sum of `paid` payouts per token on mainnet.

## Median time to payout

The median time from a commitment's delivery being confirmed to its
settlement, over every settled commitment where the API saw both events
happen. It uses `sms_events` (migration 008):

- the span runs from the `delivery_confirmed` row's `created_at` to the
  `settlement_complete` row's;
- rows marked `suppressed` are excluded. Those are backfills: the API
  first saw the commitment after the event, so the time is unknown.

These are the times the API first observed each event, not ledger close
times, so they can run late by up to the gap between someone using the
commitment and the API reading it. The sample size is shown next to the
median.
