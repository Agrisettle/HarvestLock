# Quarterly recovery drill

## Purpose

Rehearse a 2-of-3 cooperative key recovery against testnet or a configured local Stellar network.

## Before the drill

- Confirm the network endpoint and passphrase.
- Use fresh throwaway keypairs only.
- Assign one facilitator and at least three observers.
- Keep the drill report open for timings and confusion points.

## Run

```bash
cd api
npm run recovery-drill
```

For the existing testnet script:

```bash
npm run key-recovery-exercise
```

The script creates throwaway accounts, sets three guardians, simulates loss of the lead key, rotates to a replacement, and verifies the old key is rejected.

## Evidence

Record the transaction hashes printed by the script, and attach this report:

- [Recovery drill report template](../recovery-drill-report-template.md)

## Failure handling

- Stop on a setup or funding failure.
- Verify Friendbot/testnet availability for testnet runs.
- Never use production or funded personal keypairs.
- File fixes for any confusing step before the next quarter.
