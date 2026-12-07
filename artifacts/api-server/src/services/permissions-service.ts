import { pool } from "@workspace/db";
import { logger } from "../lib/logger.js";
import { ALL_RESOURCES, ALL_ACTIONS, validateRolePermissions, validateRoleColor, readStoredPermissions, type Resource, type Action, type PermissionMap } from "./role-permissions.js";

export { ALL_RESOURCES, ALL_ACTIONS };
export type { Resource, Action };

export interface Role {
  id: string; orgId: string; name: string; description: string | null;
  isSystem: boolean; color?: string | null; permissions: Record<Resource, Action[]> | PermissionMap; memberCount: number; createdAt: string;
}

export interface PermissionLog {
  id: string; orgId: string; userId: string; resource: string; action: string;
  allowed: boolean; reason: string | null; createdAt: string;
}

export interface PermissionsStats {
  totalRoles: number; totalMembers: number; permissionChecksToday: number;
  blockedActionsToday: number; mostActiveResource: string | null; complianceScore: number | null;
  customRoles: number; recentChanges: number; securityAlerts: number;
}

const SYSTEM_ROLES: Role[] = [
  {
    id: "role_admin", orgId: "default", name: "Administrateur", description: "Accès complet à toutes les fonctionnalités",
    isSystem: true, memberCount: 0, createdAt: new Date().toISOString(),
    permissions: Object.fromEntries(ALL_RESOURCES.map(r => [r, [...ALL_ACTIONS]])) as Record<Resource, Action[]>,
  },
  {
    id: "role_member", orgId: "default", name: "Membre", description: "Accès lecture et création limité",
    isSystem: true, memberCount: 0, createdAt: new Date().toISOString(),
    permissions: Object.fromEntries(ALL_RESOURCES.map(r => [r, ["view", "create"] as Action[]])) as Record<Resource, Action[]>,
  },
  {
    id: "role_viewer", orgId: "default", name: "Observateur", description: "Lecture seule",
    isSystem: true, memberCount: 0, createdAt: new Date().toISOString(),
    permissions: Object.fromEntries(ALL_RESOURCES.map(r => [r, ["view"] as Action[]])) as Record<Resource, Action[]>,
  },
];

/** Ligne `roles` (snake_case) -> Role (camelCase). Les roles systeme ne sont jamais ecrases. */
function mapRoleRow(r: Record<string, unknown>, memberCount: number): Role {
  return {
    id: String(r["id"]), orgId: String(r["org_id"] ?? ""), name: String(r["name"] ?? ""),
    description: (r["description"] as string | null) ?? null, isSystem: r["is_system"] === true,
    color: (r["color"] as string | null | undefined) ?? null,
    permissions: readStoredPermissions(r["permissions"]), memberCount,
    createdAt: r["created_at"] ? new Date(r["created_at"] as string).toISOString() : new Date().toISOString(),
  };
}

/**
 * Roles systeme (toujours presents) + roles personnalises de l'organisation. Avant : des qu'un role
 * personnalise existait, les roles systeme disparaissaient de la liste. memberCount = membres reellement
 * rattaches (team_members.role_id), jamais un nombre fixe.
 */
export async function getRoles(orgId: string): Promise<Role[]> {
  const client = await pool.connect();
  try {
    const res = await client.query(`SELECT * FROM roles WHERE org_id=$1 AND COALESCE(is_system,false)=false ORDER BY created_at ASC`, [orgId]);
    const counts = new Map<string, number>();
    try {
      const c = await client.query(`SELECT role_id, COUNT(*)::int AS n FROM team_members WHERE org_id=$1 AND role_id IS NOT NULL GROUP BY role_id`, [orgId]);
      for (const row of c.rows) counts.set(String(row.role_id), Number(row.n));
    } catch { /* team_members.role_id absent : comptes a 0 */ }
    return [
      ...SYSTEM_ROLES.map(r => ({ ...r, memberCount: counts.get(r.id) ?? 0 })),
      ...res.rows.map(r => mapRoleRow(r, counts.get(String(r.id)) ?? 0)),
    ];
  } catch { return SYSTEM_ROLES; } finally { client.release(); }
}

type RoleInput = { name?: string; description?: string; color?: string; permissions?: string[] | Record<string, string[]>; parentRoleId?: string };

export async function createRole(orgId: string, planOrData?: string | (RoleInput & { name: string }), data?: RoleInput): Promise<Role> {
  // Resolve overloaded call: (orgId, plan, data) or (orgId, data)
  const resolvedData: RoleInput = typeof planOrData === "object" && planOrData !== null ? planOrData : (data ?? {});
  const name = typeof resolvedData.name === "string" ? resolvedData.name.trim() : "";
  if (!name) throw Object.assign(new Error("name requis"), { statusCode: 400 });
  const permissions = validateRolePermissions(resolvedData.permissions);
  const color = validateRoleColor(resolvedData.color) ?? null;
  const client = await pool.connect();
  try {
    const id = `role_${orgId}_${Date.now()}`;
    await client.query(
      `INSERT INTO roles (id, org_id, name, description, color, is_system, permissions, created_at)
       VALUES ($1,$2,$3,$4,$5,false,$6,NOW())`,
      [id, orgId, name, resolvedData.description ?? null, color, JSON.stringify(permissions)]
    );
    const res = await client.query(`SELECT * FROM roles WHERE id=$1 AND org_id=$2`, [id, orgId]);
    return mapRoleRow(res.rows[0], 0);
  } finally { client.release(); }
}

export async function updateRole(orgId: string, id: string, data: Partial<RoleInput> = {}): Promise<Role> {
  // Valide tout AVANT d'ecrire (400 sans ecriture partielle).
  const sets: string[] = []; const vals: unknown[] = [];
  const push = (col: string, v: unknown) => { vals.push(v); sets.push(`${col}=$${vals.length}`); };
  if (data.name !== undefined) {
    const n = typeof data.name === "string" ? data.name.trim() : "";
    if (!n) throw Object.assign(new Error("name invalide"), { statusCode: 400 });
    push("name", n);
  }
  if (data.description !== undefined) push("description", data.description ?? null);
  if (data.color !== undefined) push("color", validateRoleColor(data.color) ?? null);
  if (data.permissions !== undefined) push("permissions", JSON.stringify(validateRolePermissions(data.permissions)));
  const client = await pool.connect();
  try {
    // Tenant isolation: every mutation is scoped to org_id and to custom roles only — a role id from
    // another organization must never be reachable, even for admins.
    if (sets.length) {
      vals.push(id, orgId);
      const r = await client.query(`UPDATE roles SET ${sets.join(", ")}, updated_at=NOW() WHERE id=$${vals.length - 1} AND org_id=$${vals.length} AND COALESCE(is_system,false)=false`, vals);
      if (r.rowCount === 0) throw Object.assign(new Error("Role not found"), { statusCode: 404 });
    }
    const res = await client.query(`SELECT * FROM roles WHERE id=$1 AND org_id=$2`, [id, orgId]);
    if (!res.rows[0]) throw Object.assign(new Error("Role not found"), { statusCode: 404 });
    return mapRoleRow(res.rows[0], 0);
  } finally { client.release(); }
}

export async function deleteRole(orgId: string, id: string): Promise<void> {
  const client = await pool.connect();
  try {
    const r = await client.query(`DELETE FROM roles WHERE id=$1 AND org_id=$2 AND is_system=false`, [id, orgId]);
    if (r.rowCount === 0) throw Object.assign(new Error("Role not found"), { statusCode: 404 });
  } finally { client.release(); }
}

export async function assignRole(orgId: string, userId: string, roleId: string, _grantedBy?: string): Promise<void> {
  const client = await pool.connect();
  try {
    // Role must belong to the caller's org (system role ids are org-agnostic),
    // and the member row update is org-scoped.
    if (!roleId.startsWith("role_admin") && !roleId.startsWith("role_member") && !roleId.startsWith("role_viewer")) {
      const owns = await client.query(`SELECT 1 FROM roles WHERE id=$1 AND org_id=$2`, [roleId, orgId]);
      if (owns.rowCount === 0) throw Object.assign(new Error("Role not found"), { statusCode: 404 });
    }
    const r = await client.query(`UPDATE team_members SET role_id=$1, updated_at=NOW() WHERE user_id=$2 AND org_id=$3`, [roleId, userId, orgId]);
    if (r.rowCount === 0) throw Object.assign(new Error("Member not found"), { statusCode: 404 });
  } finally { client.release(); }
}

export async function getPermissionLogs(orgId: string, limit = 50): Promise<PermissionLog[]> {
  const client = await pool.connect();
  try {
    const res = await client.query(
      `SELECT * FROM permission_logs WHERE org_id=$1 ORDER BY created_at DESC LIMIT $2`,
      [orgId, limit]
    );
    return res.rows;
  } catch { return []; } finally { client.release(); }
}

export async function getAccessAudits(orgId: string, limit = 50): Promise<PermissionLog[]> {
  return getPermissionLogs(orgId, limit);
}

export async function logAccess(
  optsOrOrgId: { orgId: string; userId: string; resource: string; action: string; allowed: boolean; reason?: string } | string,
  userId?: string,
  action?: string,
  resource?: string,
  _metadata?: Record<string, unknown>,
): Promise<void> {
  // Resolve overloaded call: (opts) or (orgId, userId, action, resource, metadata)
  const orgId    = typeof optsOrOrgId === "string" ? optsOrOrgId : optsOrOrgId.orgId;
  const resolvedUserId   = typeof optsOrOrgId === "string" ? (userId ?? "system") : optsOrOrgId.userId;
  const resolvedAction   = typeof optsOrOrgId === "string" ? (action ?? "") : optsOrOrgId.action;
  const resolvedResource = typeof optsOrOrgId === "string" ? (resource ?? "") : optsOrOrgId.resource;
  const allowed  = typeof optsOrOrgId === "string" ? true : optsOrOrgId.allowed;
  const reason   = typeof optsOrOrgId === "string" ? null : (optsOrOrgId.reason ?? null);
  const client = await pool.connect();
  try {
    const id = `perm_${Date.now()}_${Math.random().toString(36).slice(2, 4)}`;
    await client.query(
      `INSERT INTO permission_logs (id, org_id, user_id, resource, action, allowed, reason, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,NOW()) ON CONFLICT DO NOTHING`,
      [id, orgId, resolvedUserId, resolvedResource, resolvedAction, allowed, reason]
    );
  } catch (err) { logger.debug({ err }, "[permissions] logAccess error"); }
  finally { client.release(); }
}

export async function getPermissionsStats(orgId: string): Promise<PermissionsStats> {
  const client = await pool.connect();
  try {
    const [rolesRes, logsRes, membersRes, topResourceRes, changesRes] = await Promise.all([
      client.query(`SELECT COUNT(*) as c FROM roles WHERE org_id=$1 AND COALESCE(is_system,false)=false`, [orgId]),
      client.query(`SELECT COUNT(*) as total, SUM(CASE WHEN allowed=false THEN 1 ELSE 0 END) as blocked FROM permission_logs WHERE org_id=$1 AND created_at > NOW()-INTERVAL '1 day'`, [orgId]),
      client.query(`SELECT COUNT(*) as c FROM organization_members WHERE organization_id=$1`, [orgId]),
      client.query(`SELECT resource, COUNT(*) as c FROM permission_logs WHERE org_id=$1 AND created_at > NOW()-INTERVAL '7 days' GROUP BY resource ORDER BY c DESC LIMIT 1`, [orgId]),
      client.query(`SELECT COUNT(*) as c FROM permission_logs WHERE org_id=$1 AND action LIKE 'role.%' AND created_at > NOW()-INTERVAL '7 days'`, [orgId]),
    ]);
    const customRoles = Number(rolesRes.rows[0]?.c ?? 0);
    const totalChecks = Number(logsRes.rows[0]?.total ?? 0);
    const blockedToday = Number(logsRes.rows[0]?.blocked ?? 0);
    const complianceScore = totalChecks > 0
      ? Math.round(((totalChecks - blockedToday) / totalChecks) * 100)
      : null;
    return {
      totalRoles: SYSTEM_ROLES.length + customRoles,
      customRoles,
      recentChanges: Number(changesRes.rows[0]?.c ?? 0),
      securityAlerts: blockedToday,
      totalMembers: Number(membersRes.rows[0]?.c ?? 0),
      permissionChecksToday: totalChecks,
      blockedActionsToday: blockedToday,
      mostActiveResource: (topResourceRes.rows[0]?.resource as string) ?? null,
      complianceScore,
    };
  } catch {
    return { totalRoles: SYSTEM_ROLES.length, customRoles: 0, recentChanges: 0, securityAlerts: 0, totalMembers: 0, permissionChecksToday: 0, blockedActionsToday: 0, mostActiveResource: null, complianceScore: null };
  } finally { client.release(); }
}
