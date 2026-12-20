# Workspace packages, generated API client, and multi-wallet support

Covers issues #583, #584, and #585.

## Workspace packages (#584)

`package.json` configures npm workspaces across `packages/*`, `buyer-app`,
`coop-pwa`, and `warehouse-app`:

- `packages/core`: shared `amount.ts` and `retry.ts`
- `packages/wallet`: shared multi-wallet adapter layer
- `packages/ui`: shared UI helpers
- `packages/api-client`: typed client generated from `api/openapi.yaml`

The three frontend apps re-export from these packages instead of keeping
divergent copies.

## Generated OpenAPI client (#583)

Run `npm run generate:api-client` (`scripts/generate-api-client.mjs`) to
regenerate `packages/api-client/src/generated.ts` from `api/openapi.yaml`.
`api/test/openapiConformance.test.ts` fails CI if `generated.ts` drifts
from `api/openapi.yaml`.

## Multi-wallet support (#585)

`packages/wallet` supports Freighter, xBull, LOBSTR, Albedo, Hana, and
Ledger:

- Remembers the last selected wallet in `localStorage` (`harvestlock.wallet.selected`).
- Checks `getNetworkPassphrase()` and throws a clear error if a wallet is
  connected to Mainnet instead of Testnet.
- Supports `signAuthEntry` for Ledger and compatible wallets.

### Manual testnet verification checklist

- [ ] Freighter: connect, sign `lock`, and submit on testnet.
- [ ] xBull: connect, sign `lock`, and submit on testnet.
- [ ] Ledger: connect, sign Soroban auth entry (`cancel` / `resolve_dispute`), and submit on testnet.
