import { randomUUID } from "node:crypto";

export type AdminRole = "auditor" | "operator" | "superadmin";

export interface AdminActor {
  id: string;
  role: AdminRole;
}

export interface AuditEntry {
  id: string;
  actorId: string;
  actorRole: AdminRole;
  action: string;
  targetType: string;
  targetId: string;
  metadata: Record<string, unknown>;
  timestamp: string;
}

const auditLog: AuditEntry[] = [];

export function clearAuditLog(): void {
  auditLog.length = 0;
}

export function getAuditLog(): readonly AuditEntry[] {
  return [...auditLog];
}

export function recordAuditEntry(
  actor: AdminActor,
  action: string,
  targetType: string,
  targetId: string,
  metadata: Record<string, unknown> = {},
): AuditEntry {
  const entry: AuditEntry = {
    id: randomUUID(),
    actorId: actor.id,
    actorRole: actor.role,
    action,
    targetType,
    targetId,
    metadata,
    timestamp: new Date().toISOString(),
  };
  auditLog.push(entry);
  return entry;
}

/**
 * Executes a mutating admin action and guarantees an audit entry is recorded.
 */
export async function executeAuditedAdminAction<T>(
  actor: AdminActor,
  action: string,
  targetType: string,
  targetId: string,
  metadata: Record<string, unknown>,
  fn: () => Promise<T> | T,
): Promise<{ result: T; auditEntry: AuditEntry }> {
  const result = await fn();
  const auditEntry = recordAuditEntry(actor, action, targetType, targetId, metadata);
  return { result, auditEntry };
}
