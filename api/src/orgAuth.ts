/**
 * Organisation roles, permission matrix, invite flow, and acting-member audit logging (#558).
 */

export type OrgRole = "viewer" | "drafter" | "approver" | "admin";

export type OrgPermission =
  | "read"
  | "draft"
  | "approve"
  | "manage_members"
  | "manage_keys";

export const ROLE_MATRIX: Record<OrgRole, readonly OrgPermission[]> = {
  viewer: ["read"],
  drafter: ["read", "draft"],
  approver: ["read", "draft", "approve"],
  admin: ["read", "draft", "approve", "manage_members", "manage_keys"],
};

export interface OrgMember {
  orgId: string;
  walletAddress: string;
  role: OrgRole;
  status: "pending" | "active" | "revoked";
  invitedBy?: string | null;
}

export interface OrgAuditEntry {
  orgId: string;
  actingMember: string;
  action: string;
  target?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export function isValidOrgRole(role: string): role is OrgRole {
  return role === "viewer" || role === "drafter" || role === "approver" || role === "admin";
}

export function hasRolePermission(role: OrgRole, permission: OrgPermission): boolean {
  return ROLE_MATRIX[role].includes(permission);
}

export function canMemberPerform(member: OrgMember | null | undefined, permission: OrgPermission): boolean {
  if (!member || member.status !== "active") return false;
  return hasRolePermission(member.role, permission);
}

export class OrgAuthorizationError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 403) {
    super(message);
    this.name = "OrgAuthorizationError";
    this.statusCode = statusCode;
  }
}

export function assertMemberPermission(
  member: OrgMember | null | undefined,
  permission: OrgPermission,
): asserts member is OrgMember {
  if (!member || member.status !== "active") {
    throw new OrgAuthorizationError("Active organisation membership required", 403);
  }
  if (!hasRolePermission(member.role, permission)) {
    throw new OrgAuthorizationError(
      `Role '${member.role}' lacks '${permission}' permission`,
      403,
    );
  }
}

export function buildAuditEntry(
  orgId: string,
  actingMember: string,
  action: string,
  target?: string,
  metadata?: Record<string, unknown>,
): OrgAuditEntry {
  return {
    orgId,
    actingMember,
    action,
    target,
    metadata,
    createdAt: new Date().toISOString(),
  };
}
