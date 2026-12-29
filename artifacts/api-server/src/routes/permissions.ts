import { Router } from "express";
import { withOrgDb } from "@workspace/db";
import { safeErrMsg } from "../lib/safe-error.js";
const errStatus = (err: unknown): number => (err && typeof err === "object" && typeof (err as { statusCode?: unknown }).statusCode === "number") ? (err as { statusCode: number }).statusCode : 500;
const errMsg = (err: unknown): string => errStatus(err) === 500 ? safeErrMsg(err) : (err instanceof Error ? err.message : String(err));
import { requireAdmin } from "../middlewares/requireAdmin.js";
import { requireAddon } from "../middlewares/planGate.js";
import { validateRolePermissions, validateRoleColor } from "../services/role-permissions.js";
import { getRoles, createRole, updateRole, deleteRole, assignRole, getPermissionLogs, getAccessAudits, logAccess, getPermissionsStats, ALL_RESOURCES, ALL_ACTIONS } from "../services/permissions-service.js";

const router = Router();
// Droit inclus Pro/Ultra (PLAN_INCLUDED_ADDONS), non vendable : garde serveur independante de l'affichage.
// Passent : plans inclus, orgs grandfathered, ligne org_addons active (droit explicite/legacy).
// Standard/Free sans droit : 402 { code: "ADDON_REQUIRED", addonKey } (meme forme que requireAddon).
// Ne gate QUE les roles personnalises ; liste des roles, attribution d'un role, journaux d'acces
// et retrait de membre restent ouverts a tout admin (gestion de base presente dans tous les plans).
const requireEnterprisePermissions = requireAddon("enterprisePermissions", "Enterprise Permissions");
const org  = (req: import("express").Request) => req.orgId ?? "default";
// Toutes les requetes SQL de ce routeur concernent l'organisation courante : elles s'executent SOUS RLS
// (role app_user + GUC de l'organisation) sur UNE connexion/transaction par appel ; chaque requete garde
// en plus son filtre org_id explicite (defense en profondeur).
const scoped = <T>(req: import("express").Request, fn: (db: import("@workspace/db").Queryable) => Promise<T>): Promise<T> =>
  withOrgDb(org(req), fn);
const plan = (req: import("express").Request) => ((req as unknown as { me?: { plan?: string } }).me?.plan ?? "Pro");

router.get("/permissions", requireAdmin, async (req, res) => {
  try {
    const [roles, stats] = await Promise.all([scoped(req, (db) => getRoles(org(req), db)), scoped(req, (db) => getPermissionsStats(org(req), db))]);
    res.json({ roles, stats, resources: ALL_RESOURCES, actions: ALL_ACTIONS, plan: plan(req) });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.get("/permissions/roles", requireAdmin, async (req, res) => {
  try {
    const roles = await scoped(req, (db) => getRoles(org(req), db));
    res.json({ roles, count: roles.length });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.post("/roles/create", requireAdmin, requireEnterprisePermissions, async (req, res) => {
  const { name, description, color, permissions, parentRoleId } = (req.body ?? {}) as {
    name?: string; description?: string; color?: string; permissions?: string[] | Record<string, string[]>; parentRoleId?: string;
  };
  if (typeof name !== "string" || !name.trim()) { res.status(400).json({ error: "name requis" }); return; }
  try {
    // Validation stricte avant toute ecriture : ressource/action inconnue ou couleur invalide -> 400.
    const cleanPerms = validateRolePermissions(permissions);
    const cleanColor = validateRoleColor(color);
    const role = await scoped(req, (db) => createRole(org(req), plan(req), { name: name.trim(), description, color: cleanColor, permissions: cleanPerms as Record<string, string[]>, parentRoleId }, db));
    // Journal dans SA transaction : un echec d'ecriture du journal (avale par logAccess) ne doit jamais annuler l'operation.
    await scoped(req, (db) => logAccess(org(req), 'system', 'role.created', 'permissions', { roleId: role.id, name }, db));
    res.status(201).json({ ok: true, role });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.patch("/roles/update/:id", requireAdmin, requireEnterprisePermissions, async (req, res) => {
  try {
    const body = (req.body ?? {}) as Partial<{ name: string; description: string; color: string; permissions: string[] | Record<string, string[]> }>;
    const patch: typeof body = {};
    if (body.name !== undefined) patch.name = body.name;
    if (body.description !== undefined) patch.description = body.description;
    if (body.color !== undefined) { validateRoleColor(body.color); patch.color = body.color; }
    if (body.permissions !== undefined) patch.permissions = validateRolePermissions(body.permissions) as Record<string, string[]>;
    const role = await scoped(req, (db) => updateRole(org(req), req.params["id"] as string, patch, db));
    await scoped(req, (db) => logAccess(org(req), 'system', 'role.updated', 'permissions', { roleId: req.params["id"] as string }, db));
    res.json({ ok: true, role });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.delete("/roles/delete/:id", requireAdmin, requireEnterprisePermissions, async (req, res) => {
  try {
    await scoped(req, (db) => deleteRole(org(req), req.params["id"] as string, db));
    await scoped(req, (db) => logAccess(org(req), 'system', 'role.deleted', 'permissions', { roleId: req.params["id"] as string }, db));
    res.json({ ok: true });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.patch("/team/permissions", requireAdmin, async (req, res) => {
  const { userId, roleId, grantedBy = 'admin' } = req.body as { userId?: string; roleId?: string; grantedBy?: string };
  if (!userId || !roleId) { res.status(400).json({ error: "userId et roleId requis" }); return; }
  try {
    await scoped(req, (db) => assignRole(org(req), userId, roleId, grantedBy, db));
    await scoped(req, (db) => logAccess(org(req), grantedBy, 'role.assigned', 'team', { userId, roleId }, db));
    res.json({ ok: true });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

router.get("/access/logs", requireAdmin, async (req, res) => {
  const limit = parseInt(req.query.limit as string || "50", 10);
  try {
    const [logs, audits] = await Promise.all([scoped(req, (db) => getPermissionLogs(org(req), limit, db)), scoped(req, (db) => getAccessAudits(org(req), limit, db))]);
    res.json({ logs, audits, count: logs.length });
  } catch (err) { res.status(errStatus(err)).json({ error: errMsg(err) }); }
});

// NOTE: POST /team/invite is handled by teamRouter (routes/team.ts) which does
// the real DB insert + email dispatch. This stub has been removed to avoid the
// duplicate route and the misleading stub response it used to send.

router.post("/team/remove", requireAdmin, async (req, res) => {
  const { userId } = req.body as { userId?: string };
  if (!userId) { res.status(400).json({ error: "userId requis" }); return; }
  await scoped(req, (db) => logAccess(org(req), 'admin', 'team.removed', 'team', { userId }, db));
  res.json({ ok: true });
});

export default router;
