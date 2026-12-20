# Arbiter console (issue #580)

Arbiters assigned to a commitment's dispute need a workspace to review
the evidence timeline, declare whether they have a conflict of interest,
accept fee-funded arbitration, and sign and submit their ruling.

## Queue

`GET /arbiters/:address/disputes` returns only the `Disputed`
commitments where `address` is named on chain as either the escalation
arbiter (`get_escalation_config`) or the fee-funded arbiter
(`get_arbiter_config`).

The caller proves it holds `address` with a ten-minute SEP-53 signature
over `HarvestLock:arbiter-queue:<address>:<timestampMs>` sent in
`x-timestamp` and `x-signature`.

## Conflict-of-interest declaration

Before accepting a fee-funded dispute or submitting a ruling, the
arbiter must record a declaration for the current dispute via
`POST /commitments/:contractId/arbiter/declarations`.

The arbiter signs:

```text
HarvestLock arbiter declaration v1
contract: <contractId>
issued: <issuedAt>
conflict: <yes | none>
statement_sha256: <hex>
```

Declarations are append-only (`arbiter_declarations` in migration 020)
and scoped to the current dispute (declarations made before the last
`dispute_resolved` or `settlement_complete` event do not carry over). A
declared conflict (`hasConflict: true`) blocks accepting or ruling and
prompts the arbiter to recuse.

## Ruling and execution

1. **Fee-funded acceptance (`accept_arbitration`):** When `actions.accept.open`
   is true (`FeeFunded` phase and no conflict declared), `POST
   /commitments/:contractId/tx/accept-arbitration` builds the unsigned
   transaction XDR for the arbiter to sign and submit.
2. **Ruling (`arbiter_rule` / `arbiter_rule_split`):** The arbiter picks
   an allowed outcome for the dispute's reason (and `cooperativeBps` when
   `outcome === "SplitFunds"`), writes the ruling's reasons (`text`), and
   signs:

```text
HarvestLock arbiter ruling v1
contract: <contractId>
issued: <issuedAt>
method: <arbiter_rule | arbiter_rule_split>
outcome: <outcome>
cooperative_bps: <cooperativeBps>
text_sha256: <hex>
```

   `POST /commitments/:contractId/arbiter/rulings` verifies the
   signature, checks that the action is open on chain, builds the
   unsigned Soroban transaction first (refusing to store a ruling the
   contract would reject), and stores the ruling in `arbiter_rulings`.
3. **Execution linking:** After the arbiter signs and submits the
   transaction on chain, `POST
   /commitments/:contractId/arbiter/rulings/:rulingId/execution` checks
   the confirmed transaction on Soroban RPC, verifies it invokes the
   exact contract, method, outcome, and `cooperativeBps`, and marks the
   ruling executed.

## Public record

`GET /commitments/:contractId/rulings` (no sign-in required) returns all
executed rulings for a commitment together with each ruling's signed
text, signature, transaction hash, and linked conflict-of-interest
declaration. `CommitmentDetail` renders this section on the commitment's
page once at least one executed ruling exists.
