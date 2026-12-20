# Dispute evidence and the shared timeline (issue #579)

When a dispute is flagged, each side has its own photos, messages and
readings. This puts them, with everything else the platform knows about
the commitment, on one timeline that every party and the arbiter see.

## The timeline

`GET /commitments/:contractId/evidence/timeline` merges four sources,
oldest first:

| Source | What | From |
|---|---|---|
| `chain` | Status changes: advances released, checkpoint, delivery confirmed, dispute flagged and resolved, settled | `sms_events`, recorded when the API observes each change. `at` is that observation time, which can trail the ledger. |
| `intake` | Delivery slots booked or cancelled, and lot regrades | `warehouse_bookings`, `lot_regrades` |
| `mediation` | Messages, offers and their system events | `mediation_entries` ([`mediation.md`](./mediation.md)) |
| `evidence` | What the parties submitted | `dispute_evidence` |

### Who can read it

Evidence can carry photos and names, so unlike the mediation thread the
timeline isn't public. A reader is one of:

- the commitment's buyer, cooperative or warehouse operator;
- its arbiter: any address the contract names in `get_escalation_config`
  or `get_arbiter_config`;
- the operator, with `x-operator-key`.

A party or arbiter proves it holds its key by signing
`HarvestLock:dispute-timeline:<contractId>:<timestampMs>` (SEP-53, as
Freighter's `signMessage` does). It sends the signature in `x-address`,
`x-timestamp` and `x-signature`. The signature is good for ten minutes
and only for that commitment. File downloads
(`GET .../evidence/:evidenceId/file`) take the same headers, and are
always served as attachments, never rendered.

## Submitting evidence

`POST /commitments/:contractId/evidence` takes one of three kinds:

- **note:** text, up to 4,000 characters.
- **reading:** a label (`moisture`), a decimal value, an optional unit
  and an optional note.
- **file:** a photo or document, base64, up to 2 MiB.

Only the three parties can submit, and only while the commitment is
`Disputed`. Each entry records the dispute it belongs to
(`dispute_deadline`).

Each submission is signed over this text:

```
HarvestLock evidence v1
contract: <contract ID>
issued: <unix seconds>
kind: file | note | reading
sha256: <content hash, lowercase hex>
supersedes: <uuid>        (corrections only)
```

The content hash is:

- for a file, the SHA-256 of its bytes, so anyone holding the original can
  check it;
- for a note, the SHA-256 of its text;
- for a reading, the SHA-256 of `label\nvalue\nunit\nnote`, with empty
  strings for missing parts.

The API recomputes the hash and checks three things: the signature
matches it, `issued` is within ten minutes, and the signature hasn't been
used before. It then stores the signed text and the signature with the
entry. Files are stored once per hash.

## Never edited, only superseded

An entry can't be changed or deleted. The API has no route that does it,
and a trigger on `dispute_evidence` and `evidence_files` rejects every
`UPDATE` and `DELETE` (migration 018), so not even a bug or a manual
query can rewrite one. To correct an entry, its submitter sends a new one
with `supersedes` set to the old id. Both stay on the timeline:

- the old entry shows `supersededBy`;
- an entry is superseded at most once, enforced by a unique index;
- only its own submitter can supersede it.

## In the apps

buyer-app, coop-pwa and warehouse-app each show the timeline in the
dispute section while a commitment is `Disputed`:

- opening it asks the wallet for the read signature, which is reused for
  ten minutes;
- each party can add a note, a reading or a file, and correct its own
  entries;
- `src/evidence.ts` holds the signed texts, the hashing and the calls.
  It is byte-identical in the three apps, and tests in coop-pwa and
  warehouse-app check this.

## Not built yet

- **Anchoring hashes on-chain.** The contract has
  `add_evidence(caller, evidence_hash)`, which stores a 32-byte digest per
  entry, up to a cap. The apps don't call it yet. Each entry's
  `contentSha256` is the value to anchor once the deployed contract
  version has the method.
- **Erasure.** Evidence isn't covered by the member-contact retention job
  (`src/maintenance.ts`). A photo with a person in it is personal data, so
  this needs a retention rule before mainnet.
- **The arbiter's own view.** Arbiters can read the timeline through the
  API today. A console for them is #580.
