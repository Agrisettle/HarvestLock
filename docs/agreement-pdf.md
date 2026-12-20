# Signed agreement PDF (#556)

A human-readable copy of a commitment's on-chain terms, generated on
demand and bound to those terms by a SHA-256 hash.

## Why a live chain read, not stored request data

The agreement is built from a fresh `get_commitment` + `get_oracle_config`
read (`api/src/agreement/terms.ts`), not from whatever was POSTed to
`/commitments/:contractId/tx/initialize` when the commitment was created.
That request body is only ever used to build the unsigned `initialize`
transaction; it is never the terms of record. Reading live off the chain
means the PDF can never drift from what the contract actually holds, and
needs no new write path on the hot `initialize` route.

`CanonicalTerms` (`api/src/agreement/terms.ts`) includes only the fields
`initialize()` fixes for good — buyer/cooperative/warehouse addresses,
token, total amount, advance bps, the claim/remainder windows, the
delivery deadline, contracted quantity, the grade price schedule, and the
oracle config if one was set. It excludes everything that changes after
initialization (status, delivered quantity, claimed flags, dispute
state, ...) — those describe progress against the terms, not the terms
themselves, and including them would make the hash a moving target.

## Hash

`hashTerms()` computes SHA-256 over a canonical JSON serialization with
keys sorted recursively (`stableStringify`), so the hash is independent
of property insertion order. The hash is:

- printed on the PDF's last line (`Terms hash (sha256): <hex>`)
- set as the PDF's Subject metadata, `harvestlock-terms-hash:sha256:<hex>`
- stored in Postgres (`agreement_hashes`, migration `025_agreement_hashes.sql`)
  the first time that commitment's PDF is generated

## Routes

- `GET /commitments/:contractId/agreement.pdf` — generates and returns
  the PDF, records its hash.
- `GET /commitments/:contractId/agreement/terms?lang=en|yo|ha|ig` —
  the same terms as structured JSON, with field labels in the requested
  language, for coop-pwa/buyer-app to render on-screen.
- `POST /commitments/agreement/verify` — body `{ "fileBase64": "..." }`;
  reads the uploaded PDF's embedded hash and reports which commitment (if
  any) a previously-generated agreement with that hash belongs to.

## Why the PDF itself is English-only

`pdf-lib`'s standard fonts only support the WinAnsi encoding, which
cannot render most of the Yoruba/Hausa/Igbo diacritics the cooperative
languages use. Embedding a Unicode font for one document was judged not
worth a new binary asset and font-embedding dependency. The PDF stays the
hash-bound legal artifact, always in the one encoding every reader (and
the verify route) can count on; the bilingual requirement from the issue
is met on-screen instead, through `GET .../agreement/terms`, which
coop-pwa (already Unicode-safe, being HTML) can render in the
cooperative's language.

The field-label translations in `api/src/agreement/labels.ts` are a
first pass, not yet reviewed by a native speaker the way
`docs/sms-templates.{yoruba,hausa,igbo}.md` were. They should get the
same review before cooperatives rely on them.

## Out of scope

Binding the hash into on-chain metadata (so the chain itself, not just
this API's Postgres cache, can attest to the agreement) is left to the
separate "Contracts issue for commitment metadata" this issue points at.
`agreement_hashes` is an off-chain cache only.
