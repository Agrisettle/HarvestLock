# HarvestLock Public API Versioning & Deprecation Policy

## Versioning Scheme

All public HTTP API endpoints are versioned under a URL path prefix (`/v1/...`).
Operational liveness and build metadata endpoints (`/health`, `/version`) remain unversioned at the root.

## Grace Period & Deprecation Headers

When a new major API version is introduced, or when unversioned legacy paths are retired:

1. **Redirect during grace period**: Legacy unversioned paths (`/commitments/*`, `/transactions/*`, `/allocation-members/*`, `/kyb/*`, `/parties/*`) respond with `308 Permanent Redirect` (preserving HTTP method and request body) to `/v1/...`.
2. **Deprecation headers**: Deprecated endpoints include:
   - `Deprecation: true` (RFC 9745)
   - `Sunset: Wed, 30 Sep 2027 23:59:59 GMT` (RFC 8594)
   - `Link: </v1/...>; rel="successor-version"`
3. **Minimum notice**: Breaking changes require a new major version prefix (`/v2`) and a minimum 6-month deprecation window before sunset.

## Changelog

### v1 (Current)
- Initial versioned public API under `/v1`.
- Covers commitment lifecycle, unsigned Soroban transaction building, transaction submission, allocation members, KYB verification, and party standing.
- Legacy unversioned routes deprecated with `308` redirect to `/v1`, `Deprecation: true`, and `Sunset: Wed, 30 Sep 2027 23:59:59 GMT`.
