/**
 * Lot RLS « equipe / profil / securite / permissions » — tests sur base REELLE, sous le role `app_user`.
 *
 * Prouve, pour routes/team.ts, routes/me.ts, routes/security.ts, routes/permissions.ts,
 * services/permissions-service.ts et services/org-settings.ts :
 *   - l'organisation A voit/ecrit ses lignes ; elle ne voit, ne modifie ni ne supprime celles de B, MEME sans le
 *     filtre `org_id` explicite (la RLS seule suffit) ;
 *   - la reservation de siege (transaction + verrou consultatif) reste atomique SOUS RLS (12 invitations
 *     concurrentes, capacite 5 : exactement 4 passent) ;
 *   - sans contexte d'organisation : zero ligne, ecritures refusees.
 * Ignores si `app_user` n'est pas utilisable (meme convention que users-rls-policy-db.test.ts).
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
import express, { type Request, type Response, type NextFunction } from "express";
import request from "supertest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
vi.mock("../services/store.js", () => ({
  store: { broadcast: vi.fn(), logActivity: vi.fn().mockResolvedValue(undefined), me: { plan: "standard" } },
}));
vi.mock("../services/mailer.js", () => ({
  mailer: { sendTeamInvitation: vi.fn(async () => ({ ok: true, id: "m1" })), sendInvitationAccepted: vi.fn(async () => ({ ok: true })) },
}));
vi.mock("../services/sessions.js", () => ({
  SESSION_TTL_MS: 604_800_000,
  createSession: vi.fn(async () => "sess"),
  updateSessionsRole: vi.fn(async () => undefined),
  invalidateAllSessions: vi.fn(async () => undefined),
}));
let seatLimit = 5;
vi.mock("../services/seat-entitlement.js", () => ({
  resolveSeatEntitlement: vi.fn(async () => ({ limit: seatLimit, plan: "pro" })),
  SeatEntitlementUnavailableError: class extends Error {},
}));

import { pool, withOrgDb } from "@workspace/db";
import { initPhase1Users } from "../services/init-phase1-users.js";
import { ensureOrganizationsTenantPolicy } from "../services/init-organizations-rls-policy.js";
import { ensureUsersTenantPolicy } from "../services/init-users-rls-policy.js";
import { dbContext } from "../middlewares/dbContext.js";
import { loadOrgSettings, upsertOrgSettings } from "../services/org-settings.js";
import {
  getRoles, createRole, updateRole, deleteRole, assignRole,
  getPermissionLogs, logAccess, getPermissionsStats,
} from "../services/permissions-service.js";
import teamRouter from "./team.js";
import meRouter from "./me.js";
import securityRouter from "./security.js";

const A = "0d5c0000-0000-4000-8000-0000000000e1";
const B = "0d5c0000-0000-4000-8000-0000000000e2";
const OWN_A = "0d5c0000-0000-4000-8000-0000000000f1";
const OWN_B = "0d5c0000-0000-4000-8000-0000000000f2";
const MEM_A = "0d5c0000-0000-4000-8000-0000000000f3";
const MEM_B = "0d5c0000-0000-4000-8000-0000000000f4";
const ROLE_A = "role_rlsmt_a";
const ROLE_B = "role_rlsmt_b";
const T = ["team_members", "team_invitations", "roles", "permission_logs", "org_settings", "org_secrets", "audits", "reports", "monitors", "user_prefs"];

let roleUsable = false;

function appFor(orgId: string, role = "owner", email = "own-a@rlsmt.test") {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    req.orgId = orgId;
    req.orgContext = { orgId, email, role } as Request["orgContext"];
    next();
  });
  app.use(dbContext); // MEME req.orgDb que la production
  app.use("/api", teamRouter);
  app.use("/api", meRouter);
  app.use("/api", securityRouter);
  return app;
}

beforeAll(async () => {
  await initPhase1Users();
  const c = await pool.connect();
  try {
    await c.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user");
    try { await c.query("SET ROLE app_user"); await c.query("RESET ROLE"); roleUsable = true; } catch { roleUsable = false; }
  } finally { c.release(); }
  if (!roleUsable) return;
  await ensureOrganizationsTenantPolicy(pool);
  await ensureUsersTenantPolicy(pool);

  for (const [id, mail, uid] of [[A, "own-a@rlsmt.test", OWN_A], [B, "own-b@rlsmt.test", OWN_B]] as const) {
    await pool.query(
      `INSERT INTO organizations (id, name, slug, owner_user_id, owner_email, plan, status)
       VALUES ($1,$2,$3,$4,$5,'pro','active') ON CONFLICT (id) DO UPDATE SET owner_email = EXCLUDED.owner_email`,
      [id, `Org ${id.slice(-2)}`, `rlsmt-${id.slice(-2)}`, uid, mail]);
  }
  for (const [uid, mail] of [[OWN_A, "own-a@rlsmt.test"], [MEM_A, "mem-a@rlsmt.test"], [OWN_B, "own-b@rlsmt.test"], [MEM_B, "mem-b@rlsmt.test"]]) {
    await pool.query(`INSERT INTO users (id, email, first_name) VALUES ($1,$2,'X') ON CONFLICT (id) DO NOTHING`, [uid, mail]);
  }
  await cleanup();
  await pool.query(
    `INSERT INTO team_members (id, org_id, email, role, status, user_id, joined) VALUES
       ('rlsmt-tm-a', $1, 'mem-a@rlsmt.test', 'member', 'active', $3, 'x'),
       ('rlsmt-tm-b', $2, 'mem-b@rlsmt.test', 'member', 'active', $4, 'x')`, [A, B, MEM_A, MEM_B]);
  // B a 3 invitations en attente : elles ne doivent JAMAIS consommer les sieges de A.
  for (let i = 0; i < 3; i++) {
    await pool.query(
      `INSERT INTO team_invitations (id, org_id, email, role, token_hash, status, expires_at)
       VALUES ($1,$2,$3,'viewer',$4,'pending', now() + interval '7 days')`, [`rlsmt-inv-b${i}`, B, `b${i}@rlsmt.test`, `h-b-${i}`]);
  }
  await pool.query(`INSERT INTO roles (id, org_id, name, is_system, permissions) VALUES ($1,$2,'Role A',false,'{}'),($3,$4,'Role B',false,'{}')`, [ROLE_A, A, ROLE_B, B]);
  await pool.query(`INSERT INTO permission_logs (id, org_id, user_id, resource, action, allowed) VALUES ('rlsmt-pl-a',$1,'u','r','a',true),('rlsmt-pl-b',$2,'u','r','a',false)`, [A, B]);
  await pool.query(`INSERT INTO org_settings (org_id, plan, org_name) VALUES ($1,'pro','Org A'),($2,'ultra','Org B') ON CONFLICT (org_id) DO UPDATE SET org_name = EXCLUDED.org_name, plan = EXCLUDED.plan`, [A, B]);
  await pool.query(`INSERT INTO org_secrets (org_id, key, value) VALUES ($1,'dataforseo_login','login-a'),($2,'dataforseo_login','login-b')`, [A, B]);
  await pool.query(`INSERT INTO audits (id, url, org_id, date) VALUES ('rlsmt-au-a1','https://a.test',$1,'2026-01-01'),('rlsmt-au-a2','https://a.test',$1,'2026-01-01'),('rlsmt-au-b1','https://b.test',$2,'2026-01-01')`, [A, B]);
});

async function cleanup() {
  await pool.query(`DELETE FROM team_members WHERE id LIKE 'rlsmt-%'`);
  await pool.query(`DELETE FROM team_invitations WHERE org_id = ANY($1::text[])`, [[A, B]]);
  await pool.query(`DELETE FROM roles WHERE id LIKE 'role_rlsmt_%' OR org_id = ANY($1::text[])`, [[A, B]]);
  await pool.query(`DELETE FROM permission_logs WHERE org_id = ANY($1::text[])`, [[A, B]]);
  await pool.query(`DELETE FROM org_settings WHERE org_id = ANY($1::text[])`, [[A, B]]);
  await pool.query(`DELETE FROM org_secrets WHERE org_id = ANY($1::text[])`, [[A, B]]);
  await pool.query(`DELETE FROM audits WHERE id LIKE 'rlsmt-%'`);
  await pool.query(`DELETE FROM user_prefs WHERE org_id = ANY($1::text[])`, [[A, B]]).catch(() => {});
}

afterAll(async () => {
  if (!roleUsable) return;
  await cleanup();
  await pool.query(`DELETE FROM organization_members WHERE organization_id = ANY($1::text[])`, [[A, B]]);
  await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [[OWN_A, MEM_A, OWN_B, MEM_B]]);
  await pool.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[A, B]]);
});

describe("RLS seule (sans filtre org_id) sur les tables du lot", () => {
  it.each(T.filter((t) => t !== "user_prefs"))("%s : A ne voit que ses lignes, sans contexte 0 ligne", async (t, ctx) => {
    if (!roleUsable) return ctx.skip();
    const col = "org_id";
    const seenByA = await withOrgDb(A, (c) => c.query(`SELECT DISTINCT ${col} AS o FROM ${t} WHERE ${col} = ANY($1::text[])`, [[A, B]]));
    expect(seenByA.rows.every((r) => r.o === A)).toBe(true);
    const none = await withOrgDb("", (c) => c.query(`SELECT count(*)::int n FROM ${t} WHERE ${col} = ANY($1::text[])`, [[A, B]]));
    expect(none.rows[0].n).toBe(0);
  });

  it("sans contexte (role restreint, GUC absent) : lecture vide et INSERT refuse", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL ROLE app_user");
      expect((await c.query(`SELECT count(*)::int n FROM team_invitations`)).rows[0].n).toBe(0);
      await expect(c.query(
        `INSERT INTO team_invitations (id, org_id, email, token_hash) VALUES ('rlsmt-x', $1, 'x@x.test', 'hx')`, [A],
      )).rejects.toThrow(/row-level security/i);
      await c.query("ROLLBACK");
    } finally { c.release(); }
  });
});

describe("services/permissions-service sous RLS", () => {
  it("A voit son role, cree le sien ; pas celui de B ; modification/suppression/attribution croisees = 404", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const roles = await withOrgDb(A, (c) => getRoles(A, c));
    const custom = roles.filter((r) => !r.isSystem);
    expect(custom.map((r) => r.id)).toEqual([ROLE_A]);
    const created = await withOrgDb(A, (c) => createRole(A, { name: "Nouveau A", permissions: { audits: ["view"] } }, undefined, c));
    expect(created.orgId).toBe(A);
    await expect(withOrgDb(A, (c) => updateRole(A, ROLE_B, { name: "pirate" }, c))).rejects.toMatchObject({ statusCode: 404 });
    await expect(withOrgDb(A, (c) => deleteRole(A, ROLE_B, c))).rejects.toMatchObject({ statusCode: 404 });
    await expect(withOrgDb(A, (c) => assignRole(A, MEM_B, ROLE_B, "x", c))).rejects.toMatchObject({ statusCode: 404 });
    // Meme avec l'orgId de B passe a la main : la RLS (contexte A) l'emporte.
    await expect(withOrgDb(A, (c) => updateRole(B, ROLE_B, { name: "pirate" }, c))).rejects.toMatchObject({ statusCode: 404 });
    await expect(withOrgDb(A, (c) => deleteRole(B, ROLE_B, c))).rejects.toMatchObject({ statusCode: 404 });
    expect((await pool.query(`SELECT name FROM roles WHERE id = $1`, [ROLE_B])).rows[0].name).toBe("Role B");
    await withOrgDb(A, (c) => deleteRole(A, created.id, c));
  });

  it("journal et statistiques : seulement A ; ecriture du journal de B depuis A refusee par la RLS", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const logs = await withOrgDb(A, (c) => getPermissionLogs(A, 50, c));
    expect(logs.map((l) => l.id)).toEqual(["rlsmt-pl-a"]);
    expect(await withOrgDb(A, (c) => getPermissionLogs(B, 50, c))).toEqual([]);
    await withOrgDb(A, (c) => logAccess(B, "u", "role.hack", "x", undefined, c)).catch(() => {});
    expect((await pool.query(`SELECT count(*)::int n FROM permission_logs WHERE org_id = $1 AND action = 'role.hack'`, [B])).rows[0].n).toBe(0);
    const stats = await withOrgDb(A, (c) => getPermissionsStats(A, c));
    expect(stats.permissionChecksToday).toBe(1);
    expect(stats.blockedActionsToday).toBe(0);
  });
});

describe("services/org-settings sous RLS", () => {
  it("A lit/ecrit ses parametres ; B illisible et non modifiable depuis A", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    expect((await withOrgDb(A, (c) => loadOrgSettings(A, c)))?.orgName).toBe("Org A");
    expect(await withOrgDb(A, (c) => loadOrgSettings(B, c))).toBeNull();
    const up = await withOrgDb(A, (c) => upsertOrgSettings(A, { orgName: "Org A v2" }, c));
    expect(up.orgName).toBe("Org A v2");
    await expect(withOrgDb(A, (c) => upsertOrgSettings(B, { orgName: "pirate" }, c))).rejects.toThrow();
    expect((await pool.query(`SELECT org_name FROM org_settings WHERE org_id = $1`, [B])).rows[0].org_name).toBe("Org B");
  });
});

describe("routes/team.ts sous RLS (req.orgDb de production)", () => {
  it("reservation de siege : 12 invitations concurrentes, capacite 5 => exactement 3 (proprietaire + 1 membre + 3 ; les 3 invitations de B ne comptent pas)", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    seatLimit = 5;
    const app = appFor(A);
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      request(app).post("/api/team/invite").send({ email: `n${i}@rlsmt.test`, role: "member" })));
    const ok = results.filter((r) => r.status === 201).length;
    const refused = results.filter((r) => r.status === 402 && r.body.code === "SEAT_LIMIT_REACHED").length;
    expect(ok).toBe(3); // used = 1 (proprietaire) + 1 membre actif (mem-a) + 3 = 5
    expect(refused).toBe(9);
    const rows = await pool.query(`SELECT org_id, count(*)::int n FROM team_invitations WHERE org_id = ANY($1::text[]) AND status='pending' GROUP BY org_id`, [[A, B]]);
    expect(Object.fromEntries(rows.rows.map((r) => [r.org_id, r.n]))).toEqual({ [A]: 3, [B]: 3 });
  });

  it("PATCH/DELETE d'un membre de B depuis A : 404 ; B intact", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const app = appFor(A);
    expect((await request(app).patch("/api/team/rlsmt-tm-b").send({ role: "admin" })).status).toBe(404);
    expect((await request(app).delete("/api/team/rlsmt-tm-b")).status).toBe(404);
    expect((await pool.query(`SELECT role, status FROM team_members WHERE id='rlsmt-tm-b'`)).rows[0]).toEqual({ role: "member", status: "active" });
  });

  it("PATCH d'un membre de A : role modifie ; GET /organizations renvoie l'organisation courante", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const app = appFor(A);
    const r = await request(app).patch("/api/team/rlsmt-tm-a").send({ role: "viewer" });
    expect(r.status).toBe(200);
    expect(r.body.member.role).toBe("viewer");
    const orgs = await request(app).get("/api/organizations");
    expect(orgs.status).toBe(200);
    expect(orgs.body.organizations[0]).toMatchObject({ id: A, isCurrent: true });
  });

  it("contributions : seuls les audits de A sont comptes", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const r = await request(appFor(A)).get("/api/team/contributions");
    expect(r.status).toBe(200);
    expect(r.body.totals.audits).toBe(2);
    const rb = await request(appFor(B, "owner", "own-b@rlsmt.test")).get("/api/team/contributions");
    expect(rb.body.totals.audits).toBe(1);
  });
});

describe("routes/me.ts et routes/security.ts sous RLS", () => {
  it("/me/storage et /data/storage : comptes de l'organisation courante uniquement", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const a = await request(appFor(A)).get("/api/me/storage");
    expect(a.status).toBe(200);
    expect(a.body.counts.audits).toBe(2);
    const b = await request(appFor(B, "owner", "own-b@rlsmt.test")).get("/api/data/storage");
    expect(b.status).toBe(200);
    expect(b.body.audits).toBe(1);
  });

  it("identifiants DataForSEO : chaque organisation ne voit/ecrase/supprime que les siens", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const appA = appFor(A);
    const st = await request(appA).get("/api/me/dataforseo/status");
    expect(st.status).toBe(200);
    expect(st.body.login === "" || st.body.login === "login-a").toBe(true);
    expect((await request(appA).post("/api/me/dataforseo/credentials").send({ login: "nouveau-a", password: "pw" })).status).toBe(200);
    const rows = await pool.query(`SELECT org_id, value FROM org_secrets WHERE key='dataforseo_login' AND org_id = ANY($1::text[]) ORDER BY org_id`, [[A, B]]);
    expect(rows.rows).toEqual([{ org_id: A, value: "nouveau-a" }, { org_id: B, value: "login-b" }]);
    expect((await request(appA).delete("/api/me/dataforseo/credentials")).status).toBe(200);
    const left = await pool.query(`SELECT org_id FROM org_secrets WHERE key='dataforseo_login' AND org_id = ANY($1::text[])`, [[A, B]]);
    expect(left.rows).toEqual([{ org_id: B }]);
  });

  it("/security/score lit org_settings de A sous RLS (plan de A, pas de B)", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const r = await request(appFor(A)).get("/api/security/score");
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).toContain("pro");
    expect(JSON.stringify(r.body)).not.toContain("ultra");
  });
});
