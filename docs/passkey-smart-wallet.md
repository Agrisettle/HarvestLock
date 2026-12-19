# Buyer passkey smart wallet (issue #586)

Corporate procurement laptops often block browser extensions such as
Freighter. `buyer-app` supports a passkey smart wallet powered by
WebAuthn platform authenticators (Touch ID / Windows Hello) and
sponsored smart-account deployment.

## Provisioning

`buyer-app/src/passkey.ts` shares the sponsored registration flow with
`coop-pwa/src/passkey.ts`:

1. `POST /register/options` on `VITE_PASSKEY_SPONSOR` returns WebAuthn
   creation options and a `challengeId`.
2. `navigator.credentials.create` creates a resident, user-verifying
   platform credential.
3. `POST /register/deploy` deploys and funds the testnet smart account
   contract (`C...`) with optional organisation policy parameters.

## Organisation policies

A buyer can configure policy guardrails at provisioning time:

- **Daily limit (`dailyLimitStroops`):** maximum total stroops the
  passkey account may lock in a day.
- **Large-lock approver (`largeLockThresholdStroops`, `approverAddress`):**
  locks at or above the threshold require an approver co-signature.

`checkLockPolicy` validates these rules in the UI before requesting a
WebAuthn assertion, and the smart-account contract enforces them on
chain.
