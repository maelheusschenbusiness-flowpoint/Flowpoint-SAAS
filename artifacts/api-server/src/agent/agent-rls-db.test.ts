/**
 * Outils de l'agent IA sous RLS — tests sur base REELLE (role `app_user` utilisable requis,
 * sinon les tests sont ignores : meme convention que organizations-rls-policy-db.test.ts).
 *
 * Prouve que `executeTool`, `undoAction`, `resolveEffectivePermissions` et
 * `createNavigationProposal` s'executent sous `app_user` + GUC `app.current_org_id`,
 * que A voit/ecrit ses lignes, que B est inaccessible (y compris SANS filtre `org_id`
 * explicite : c'est la RLS qui bloque), que l'annulation (undo) ne franchit pas les
 * organisations, qu'un undo « perime » annule toute la transaction (aucune restauration
 * partielle) et qu'il n'y a pas de contamination entre connexions du pool sous charge.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
vi.mock("../services/store.js", () => ({
  store: { broadcast: vi.fn(), logActivity: vi.fn().mockResolvedValue(undefined), me: { plan: "standard" } },
}));

import { pool, withOrgDb } from "@workspace/db";
import { initAgentTables } from "../services/init-agent-tables.js";
import { ensureOrganizationsTenantPolicy } from "../services/init-organizations-rls-policy.js";
import { executeTool, type ExecuteContext } from "./tool-executor.js";
import { undoAction } from "./undo.js";
import { orgQueryable } from "./org-db.js";
import { resolveEffectivePermissions } from "./permissions.js";
import { createNavigationProposal } from "./proposals.js";

const ORG_A = "a9e00000-0000-4000-8000-0000000000a1";
const ORG_B = "a9e00000-0000-4000-8000-0000000000b2";
const ALL_PERMS = new (class extends Set<string> { override has(): boolean { return true; } })();

let roleUsable = false;

function ctxFor(orgId: string): ExecuteContext {
  return { orgId, userId: "u-" + orgId.slice(-2), conversationId: "conv-" + orgId.slice(-2),
    provider: "test", model: "test", effectivePerms: ALL_PERMS, orgPlan: "ultra" };
}
const call = (name: string, args: Record<string, unknown>) => ({ id: "tc-" + name, name, arguments: args });

async function cleanup() {
  for (const t of ["missions", "audits", "calendar_events", "ai_action_logs", "ai_action_proposals",
    "org_member_permissions", "mission_history"]) {
    await pool.query(`DELETE FROM ${t} WHERE org_id = ANY($1::text[])`, [[ORG_A, ORG_B]]);
  }
}

beforeAll(async () => {
  const c = await pool.connect();
  try {
    const has = await c.query("SELECT 1 FROM pg_roles WHERE rolname = 'app_user'");
    if (has.rowCount === 0) await c.query("CREATE ROLE app_user NOLOGIN");
    try { await c.query("SET ROLE app_user"); await c.query("RESET ROLE"); roleUsable = true; }
    catch { roleUsable = false; }
  } finally { c.release(); }
  if (!roleUsable) return;
  await initAgentTables();
  await ensureOrganizationsTenantPolicy(pool);
  await pool.query("GRANT USAGE ON SCHEMA public TO app_user");
  await pool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user");
  await cleanup();
  for (const [org, n] of [[ORG_A, "A"], [ORG_B, "B"]] as const) {
    await pool.query(`INSERT INTO missions (id, org_id, title) VALUES ($1,$2,$3)`, [`m-${n}-1`, org, `Mission ${n}1`]);
    await pool.query(`INSERT INTO missions (id, org_id, title) VALUES ($1,$2,$3)`, [`m-${n}-2`, org, `Mission ${n}2`]);
    await pool.query(`INSERT INTO audits (id, org_id, url) VALUES ($1,$2,$3)`, [`au-${n}-1`, org, `https://${n}.example.test`]);
  }
});

afterAll(async () => { if (roleUsable) await cleanup(); });

describe("outils agent sous RLS", () => {
  it("l'executeur lie a l'organisation tourne sous app_user avec le bon GUC", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const r = await orgQueryable(ORG_A).query(
      `SELECT current_user AS u, current_setting('app.current_org_id', true) AS org`);
    expect(r.rows[0]).toEqual({ u: "app_user", org: ORG_A });
  });

  it("la RLS bloque B meme SANS filtre org_id explicite (defense en profondeur)", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const a = orgQueryable(ORG_A);
    expect((await a.query(`SELECT id FROM missions WHERE id = 'm-B-1'`)).rowCount).toBe(0);
    expect((await a.query(`UPDATE missions SET title='pwn' WHERE id = 'm-B-1'`)).rowCount).toBe(0);
    expect((await a.query(`DELETE FROM missions WHERE id = 'm-B-1'`)).rowCount).toBe(0);
    expect((await a.query(`DELETE FROM audits WHERE id = 'au-B-1'`)).rowCount).toBe(0);
    await expect(a.query(
      `INSERT INTO missions (id, org_id, title) VALUES ('m-forge', $1, 'x')`, [ORG_B])).rejects.toThrow(/row-level security/i);
    const b = await pool.query(`SELECT title FROM missions WHERE id = 'm-B-1'`);
    expect(b.rows[0].title).toBe("Mission B1");
  });

  it("sans contexte d'organisation : aucun acces tenant-scoped (GUC absent ou 'default')", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    expect((await orgQueryable("default").query(`SELECT id FROM missions`)).rowCount).toBe(0);
    expect((await orgQueryable("").query(`SELECT id FROM missions`)).rowCount).toBe(0);
    expect((await orgQueryable("inconnue").query(`SELECT id FROM audits`)).rowCount).toBe(0);
  });

  it("list_missions : A ne voit que ses missions (sortie inchangee)", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const r = await executeTool(call("list_missions", {}), ctxFor(ORG_A));
    expect(r.ok).toBe(true);
    expect(r.content).toContain("m-A-1");
    expect(r.content).toContain("m-A-2");
    expect(r.content).not.toContain("m-B-");
  });

  it("delete_mission / delete_audit : l'appartenance est verifiee ET tient sous RLS", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const m = await executeTool(call("delete_mission", { id: "m-B-1" }), ctxFor(ORG_A));
    expect(m.ok).toBe(false);
    expect(m.content).toContain("introuvable");
    const a = await executeTool(call("delete_audit", { auditId: "au-B-1" }), ctxFor(ORG_A));
    expect(a.ok).toBe(false);
    expect((await pool.query(`SELECT 1 FROM missions WHERE id='m-B-1'`)).rowCount).toBe(1);
    expect((await pool.query(`SELECT 1 FROM audits WHERE id='au-B-1'`)).rowCount).toBe(1);
    // Et pour sa propre organisation, la suppression fonctionne.
    const own = await executeTool(call("delete_audit", { auditId: "au-A-1" }), ctxFor(ORG_A));
    expect(own.ok).toBe(true);
    expect((await pool.query(`SELECT 1 FROM audits WHERE id='au-A-1'`)).rowCount).toBe(0);
  });

  it("create_mission + journal ai_action_logs ecrits sous RLS dans la bonne organisation", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const r = await executeTool(call("create_mission", { title: "Creee par agent" }), ctxFor(ORG_A));
    expect(r.ok).toBe(true);
    const row = await pool.query(`SELECT org_id FROM missions WHERE title='Creee par agent'`);
    expect(row.rows.map((x) => x.org_id)).toEqual([ORG_A]);
    const log = await pool.query(`SELECT org_id FROM ai_action_logs WHERE id = $1`, [r.actionLogId]);
    expect(log.rows[0].org_id).toBe(ORG_A);
  });

  it("undo : delete_mission est restauree par A ; B ne peut ni lire ni annuler le journal de A", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const del = await executeTool(call("delete_mission", { id: "m-A-2" }), ctxFor(ORG_A));
    expect(del.ok).toBe(true);
    expect((await pool.query(`SELECT 1 FROM missions WHERE id='m-A-2'`)).rowCount).toBe(0);

    const cross = await undoAction(del.actionLogId!, ORG_B, "u-b");
    expect(cross.ok).toBe(false);
    expect(cross.code).toBe("NOT_FOUND");
    expect((await pool.query(`SELECT undone_at FROM ai_action_logs WHERE id=$1`, [del.actionLogId])).rows[0].undone_at).toBeNull();
    expect((await pool.query(`SELECT 1 FROM missions WHERE id='m-A-2'`)).rowCount).toBe(0);

    const ok = await undoAction(del.actionLogId!, ORG_A, "u-a");
    expect(ok.ok).toBe(true);
    const back = await pool.query(`SELECT org_id FROM missions WHERE id='m-A-2'`);
    expect(back.rows[0].org_id).toBe(ORG_A);
    expect((await pool.query(`SELECT undone_at FROM ai_action_logs WHERE id=$1`, [del.actionLogId])).rows[0].undone_at).not.toBeNull();
    expect((await undoAction(del.actionLogId!, ORG_A, "u-a")).code).toBe("ALREADY_UNDONE");
  });

  it("undo batch perime : toute la transaction est annulee (aucune restauration partielle)", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    await pool.query(`INSERT INTO calendar_events (id, org_id, title, date) VALUES
      ('ce-1',$1,'e1','2026-01-10'),('ce-2',$1,'e2','2026-01-11')`, [ORG_A]);
    const ts = (await pool.query(`SELECT updated_at FROM calendar_events WHERE id='ce-1'`)).rows[0].updated_at as Date;
    const snap = { batchType: "reschedule_week",
      events: [{ id: "ce-1", date: "2026-01-03" }, { id: "ce-2", date: "2026-01-04" }],
      // ce-1 : version exacte (restauration possible) ; ce-2 : version perimee → stale
      postWriteVersions: { "ce-1": ts.toISOString(), "ce-2": "2000-01-01T00:00:00.000Z" } };
    await pool.query(
      `INSERT INTO ai_action_logs (id, org_id, user_id, conversation_id, provider, model, tool, args,
         confirmation_level, result, undo_snapshot, version_after, created_at)
       VALUES ('al-stale',$1,'u','c','t','m','reschedule_week','{}','none','ok',$2,NULL,NOW())`,
      [ORG_A, JSON.stringify(snap)]);
    const r = await undoAction("al-stale", ORG_A, "u-a");
    expect(r.code).toBe("PROPOSAL_STALE");
    const rows = await pool.query(`SELECT id, date FROM calendar_events WHERE org_id=$1 ORDER BY id`, [ORG_A]);
    expect(rows.rows.map((x) => x.date)).toEqual(["2026-01-10", "2026-01-11"]); // ce-1 NON restaure (rollback)
  });

  it("permissions et propositions : lues/ecrites sous RLS, par organisation", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    await pool.query(`INSERT INTO org_member_permissions (org_id, user_id, permission, mode) VALUES ($1,'u1','missions.write','revoke')`, [ORG_A]);
    const pa = await resolveEffectivePermissions("u1", ORG_A, "admin");
    const pb = await resolveEffectivePermissions("u1", ORG_B, "admin");
    expect(pa.has("missions.write")).toBe(false);
    expect(pb.has("missions.write")).toBe(true);
    const prop = await createNavigationProposal({ orgId: ORG_A, userId: "u1", conversationId: "c1", provider: "t", model: "m",
      navActions: [{ destinationId: "audits-list", label: "Audits", openMode: "page" } as never] });
    expect(prop).not.toBeNull();
    const row = await pool.query(`SELECT org_id FROM ai_action_proposals WHERE id=$1`, [prop!.proposalId]);
    expect(row.rows[0].org_id).toBe(ORG_A);
  });

  it("concurrence : 60 appels paralleles sur 2 organisations, aucune contamination entre connexions du pool", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    const orgs = Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? ORG_A : ORG_B));
    const results = await Promise.all(orgs.map((o) => executeTool(call("list_missions", {}), ctxFor(o))));
    results.forEach((r, i) => {
      const own = orgs[i] === ORG_A ? "m-A-" : "m-B-";
      const other = orgs[i] === ORG_A ? "m-B-" : "m-A-";
      expect(r.ok).toBe(true);
      expect(r.content).toContain(own);
      expect(r.content).not.toContain(other);
    });
    // Une connexion du pool reutilisee ensuite ne garde ni role ni GUC.
    const after = await pool.query(`SELECT current_user AS u, current_setting('app.current_org_id', true) AS org`);
    expect(after.rows[0].u).not.toBe("app_user");
    expect(after.rows[0].org || "").toBe("");
    void withOrgDb;
  });
});
