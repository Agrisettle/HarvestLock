import { createHash, randomBytes } from "node:crypto";

/**
 * Scoped API keys for organisations and integrations (#553).
 * Keys are shown once at creation, stored as SHA-256 hashes, and can never
 * authorise on-chain signing or submission (read or unsigned XDR build only).
 */

export type ApiKeyScope =
  | "read:commitments"
  | "read:exposure"
  | "read:treasury"
  | "write:drafts"
  | "write:build_xdr";

export const ALLOWED_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  "read:commitments",
  "read:exposure",
  "read:treasury",
  "write:drafts",
  "write:build_xdr",
];

export type RouteFamily =
  | "commitments:read"
  | "exposure:read"
  | "treasury:read"
  | "drafts:write"
  | "xdr:build"
  | "tx:submit"
  | "org:manage";

export const ROUTE_FAMILY_REQUIREMENT: Record<
  RouteFamily,
  ApiKeyScope | "FORBIDDEN_FOR_API_KEY"
> = {
  "commitments:read": "read:commitments",
  "exposure:read": "read:exposure",
  "treasury:read": "read:treasury",
  "drafts:write": "write:drafts",
  "xdr:build": "write:build_xdr",
  "tx:submit": "FORBIDDEN_FOR_API_KEY",
  "org:manage": "FORBIDDEN_FOR_API_KEY",
};

export interface ApiKeyRecord {
  id: string;
  orgId: string;
  name: string;
  keyPrefix: string;
  keyHash: string;
  scopes: ApiKeyScope[];
  createdBy: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface GeneratedApiKey {
  plaintext: string;
  keyPrefix: string;
  keyHash: string;
}

export function hashApiKey(plaintext: string): string {
  return createHash("sha256").update(plaintext).digest("hex");
}

export function generateApiKey(): GeneratedApiKey {
  const secret = randomBytes(24).toString("hex");
  const plaintext = `hl_live_${secret}`;
  return {
    plaintext,
    keyPrefix: plaintext.slice(0, 14),
    keyHash: hashApiKey(plaintext),
  };
}

export function validateScopes(scopes: string[]): ApiKeyScope[] {
  const unique = new Set<ApiKeyScope>();
  for (const s of scopes) {
    if (!ALLOWED_API_KEY_SCOPES.includes(s as ApiKeyScope)) {
      throw new ApiKeyError(`Invalid or disallowed API key scope: ${s}`, 400);
    }
    unique.add(s as ApiKeyScope);
  }
  if (unique.size === 0) {
    throw new ApiKeyError("At least one scope is required", 400);
  }
  return [...unique];
}

export class ApiKeyError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 403) {
    super(message);
    this.name = "ApiKeyError";
    this.statusCode = statusCode;
  }
}

export function verifyApiKeyForRoute(
  record: ApiKeyRecord | null | undefined,
  routeFamily: RouteFamily,
  now = new Date(),
): ApiKeyRecord {
  if (!record) {
    throw new ApiKeyError("Invalid API key", 401);
  }
  if (record.revokedAt) {
    throw new ApiKeyError("API key has been revoked", 401);
  }
  if (record.expiresAt && new Date(record.expiresAt).getTime() <= now.getTime()) {
    throw new ApiKeyError("API key has expired", 401);
  }

  const requirement = ROUTE_FAMILY_REQUIREMENT[routeFamily];
  if (requirement === "FORBIDDEN_FOR_API_KEY") {
    throw new ApiKeyError(
      `API keys cannot authorise '${routeFamily}' (wallet signature required)`,
      403,
    );
  }
  if (!record.scopes.includes(requirement)) {
    throw new ApiKeyError(
      `API key lacks required scope '${requirement}' for '${routeFamily}'`,
      403,
    );
  }
  return record;
}
