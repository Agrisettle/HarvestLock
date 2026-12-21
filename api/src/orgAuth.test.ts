import { describe, expect, it } from "vitest";
import {
  assertMemberPermission,
  buildAuditEntry,
  canMemberPerform,
  hasRolePermission,
  isValidOrgRole,
  OrgAuthorizationError,
  ROLE_MATRIX,
  type OrgMember,
  type OrgPermission,
  type OrgRole,
} from "./orgAuth.js";

describe("orgAuth role matrix (#558)", () => {
  const roles: OrgRole[] = ["viewer", "drafter", "approver", "admin"];
  const permissions: OrgPermission[] = [
    "read",
    "draft",
    "approve",
    "manage_members",
    "manage_keys",
  ];

  it("enforces the exact role-permission matrix", () => {
    const expected: Record<OrgRole, OrgPermission[]> = {
      viewer: ["read"],
      drafter: ["read", "draft"],
      approver: ["read", "draft", "approve"],
      admin: ["read", "draft", "approve", "manage_members", "manage_keys"],
    };

    for (const role of roles) {
      expect(ROLE_MATRIX[role]).toEqual(expected[role]);
      for (const perm of permissions) {
        expect(hasRolePermission(role, perm)).toBe(expected[role].includes(perm));
      }
    }
  });

  it("rejects inactive or missing memberships", () => {
    const pending: OrgMember = {
      orgId: "org-1",
      walletAddress: "GABC",
      role: "admin",
      status: "pending",
    };
    const revoked: OrgMember = {
      orgId: "org-1",
      walletAddress: "GABC",
      role: "admin",
      status: "revoked",
    };

    expect(canMemberPerform(null, "read")).toBe(false);
    expect(canMemberPerform(pending, "read")).toBe(false);
    expect(canMemberPerform(revoked, "read")).toBe(false);
    expect(() => assertMemberPermission(pending, "read")).toThrow(OrgAuthorizationError);
  });

  it("throws 403 OrgAuthorizationError when role lacks permission", () => {
    const viewer: OrgMember = {
      orgId: "org-1",
      walletAddress: "GVIEW",
      role: "viewer",
      status: "active",
    };
    expect(() => assertMemberPermission(viewer, "read")).not.toThrow();
    expect(() => assertMemberPermission(viewer, "draft")).toThrow(
      "Role 'viewer' lacks 'draft' permission",
    );
  });

  it("validates org roles and records acting member in audit entry", () => {
    expect(isValidOrgRole("approver")).toBe(true);
    expect(isValidOrgRole("superadmin")).toBe(false);

    const entry = buildAuditEntry("org-1", "GAPPROVER", "commitment.approve", "C123", {
      amount: "1000",
    });
    expect(entry.orgId).toBe("org-1");
    expect(entry.actingMember).toBe("GAPPROVER");
    expect(entry.action).toBe("commitment.approve");
    expect(entry.target).toBe("C123");
    expect(entry.metadata).toEqual({ amount: "1000" });
    expect(typeof entry.createdAt).toBe("string");
  });
});
