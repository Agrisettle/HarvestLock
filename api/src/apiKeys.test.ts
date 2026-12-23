import { describe, expect, it } from "vitest";
import {
  ApiKeyError,
  generateApiKey,
  hashApiKey,
  validateScopes,
  verifyApiKeyForRoute,
  type ApiKeyRecord,
  type RouteFamily,
} from "./apiKeys.js";

function makeRecord(overrides: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
  const gen = generateApiKey();
  return {
    id: "key-1",
    orgId: "org-1",
    name: "ERP Cron",
    keyPrefix: gen.keyPrefix,
    keyHash: gen.keyHash,
    scopes: ["read:commitments", "read:exposure"],
    createdBy: "GADMIN",
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    ...overrides,
  };
}

describe("scoped API keys (#553)", () => {
  it("generates a prefixed plaintext key and deterministic SHA-256 hash", () => {
    const gen = generateApiKey();
    expect(gen.plaintext.startsWith("hl_live_")).toBe(true);
    expect(gen.keyPrefix).toBe(gen.plaintext.slice(0, 14));
    expect(hashApiKey(gen.plaintext)).toBe(gen.keyHash);
    expect(gen.keyHash).toHaveLength(64);
  });

  it("rejects disallowed scopes such as on-chain signing", () => {
    expect(() => validateScopes(["sign:tx"])).toThrow(ApiKeyError);
    expect(() => validateScopes([])).toThrow(ApiKeyError);
    expect(validateScopes(["read:commitments", "read:commitments"])).toEqual([
      "read:commitments",
    ]);
  });

  it("enforces scopes on every route family and blocks tx:submit / org:manage", () => {
    const fullKey = makeRecord({
      scopes: [
        "read:commitments",
        "read:exposure",
        "read:treasury",
        "write:drafts",
        "write:build_xdr",
      ],
    });

    const allowedFamilies: RouteFamily[] = [
      "commitments:read",
      "exposure:read",
      "treasury:read",
      "drafts:write",
      "xdr:build",
    ];
    for (const family of allowedFamilies) {
      expect(() => verifyApiKeyForRoute(fullKey, family)).not.toThrow();
    }

    expect(() => verifyApiKeyForRoute(fullKey, "tx:submit")).toThrow(
      "API keys cannot authorise 'tx:submit'",
    );
    expect(() => verifyApiKeyForRoute(fullKey, "org:manage")).toThrow(
      "API keys cannot authorise 'org:manage'",
    );

    const readOnly = makeRecord({ scopes: ["read:commitments"] });
    expect(() => verifyApiKeyForRoute(readOnly, "drafts:write")).toThrow(
      "API key lacks required scope 'write:drafts'",
    );
  });

  it("rejects revoked and expired keys", () => {
    const revoked = makeRecord({ revokedAt: "2026-01-01T00:00:00Z" });
    expect(() => verifyApiKeyForRoute(revoked, "commitments:read")).toThrow(
      "API key has been revoked",
    );

    const expired = makeRecord({ expiresAt: "2026-01-01T00:00:00Z" });
    expect(() =>
      verifyApiKeyForRoute(expired, "commitments:read", new Date("2026-02-01T00:00:00Z")),
    ).toThrow("API key has expired");
  });
});
