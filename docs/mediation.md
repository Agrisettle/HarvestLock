# Mediation before arbitration (issue #582)

Most disputes settle by talking. While a commitment is `Disputed`, its
buyer, cooperative and warehouse operator share a thread of messages and
settlement offers. Accepting an offer stages the on-chain resolution as a
multi-party proposal, which the existing approve and finalize steps
complete.

## Flow

1. Any party flags a dispute (`flag_dispute`). The thread for this dispute
   starts empty. A thread is keyed by `(contract_id, dispute_deadline)`,
   and every flag sets a new deadline, so a later dispute on the same
   commitment starts a new thread.
2. Parties post **messages** and **offers**. There are two kinds of offer,
   matching the contract's two consensual exits:
   - **resume:** `resolve_dispute()`, which restores the pre-dispute
     status. The buyer, cooperative and warehouse operator all sign.
   - **split:** `resolve_dispute_split(cooperative_bps)`, which pays
     `cooperative_bps` of the remaining escrow to the cooperative and the
     rest to the buyer, and ends the deal as `SettledBySplit`. The buyer
     and the cooperative sign. "Accept grade B at 92%" is a split at
     `9200`, with the words in the offer's text.
3. Another party **accepts** an offer. For a split, it must be the buyer
   or the cooperative, since only they sign that call. The API then:
   - simulates and builds the call, so a call the contract would reject
     leaves the offer open;
   - marks the offer accepted and every other open offer superseded,
     adding a system entry for each;
   - stages the proposal, with the accepter as its source account.
4. Each app's dispute section already polls
   `GET .../tx/resolve-dispute/propose`, which now also returns a staged
   `resolve_dispute_split`. The remaining parties approve their auth
   entries there, and the proposer finalizes as before.

The author can **withdraw** an open offer. Entries are append-only:
messages are never edited, and an offer's status only moves from `open`
to `accepted`, `withdrawn` or `superseded`, each move recorded as a system
entry.

## Who wrote what: signed requests

The API has no sessions yet ([`identity-session-model.md`](./identity-session-model.md)
is still a design), so it can't trust a request's claimed author. Every
write carries the author's **SEP-53 signed-message** signature, made with
Freighter's `signMessage`, over this exact text:

```
HarvestLock mediation v1
contract: <contract ID>
issued: <unix seconds>
action: message | offer | accept | withdraw
offer: resume | split              (offers only)
cooperative_bps: <0–10000>         (split offers only)
offer_id: <uuid>                   (accept and withdraw only)
text: <message or offer text>      (messages and offers only)
```

The API checks three things:

- the signature verifies for the claimed address;
- `issued` is within 10 minutes of its clock;
- the signature hasn't been used before (a replay gets a 409).

It stores the signed text and the signature with each entry, so anyone
can re-check later who agreed to what. The wallet's prompt shows the
whole text, which is why it names the contract and the terms.

`api/src/mediation.ts` builds the text on the server. Each app has a
copy in `src/mediation.ts`: coop-pwa's must stay identical to
buyer-app's, and a test checks this. The tests pin the same strings on
both sides.

## Translations

System entries are stored as event keys (`offer_accepted`,
`offer_withdrawn`, `offer_superseded`), not English. coop-pwa renders
every thread string, system events included, through its i18n catalog
(`mediation.*` keys), so yo/ha/ig translations apply as they're added.
buyer-app is English-only, like the rest of that app.

## Not built yet

- **SMS notification of new offers.** The parties' phone numbers aren't
  stored anywhere: the API only holds member farmers' numbers, for the
  allocation ledger. Notifying the parties needs the identity model
  above first. Until then the apps poll the thread every 15 seconds while
  it's open.
- **warehouse-app.** The warehouse operator can't use the thread from
  warehouse-app yet. The API accepts the operator's signed messages and
  offers, and the operator can sign them from coop-pwa or buyer-app with
  the same wallet.
