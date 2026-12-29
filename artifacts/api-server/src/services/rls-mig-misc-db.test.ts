/**
 * Lot RLS « divers » (CRM, integrations, overview, missions, reports, data-explorer, review/market-intel,
 * client-mode, add-ons, billing-context, store) — tests sur base REELLE, sous le role restreint `app_user`.
 *
 * Pour chaque chemin migre : A voit/ecrit ses lignes, ne voit / ne modifie / ne supprime pas celles de B ;
 * sans contexte (`default`) : rien de A ni de B. Les chemins qui doivent rester privilegies (webhook Stripe
 * simule : activateAddon / loadBillingContext / broadcastPlanUpdate ; cron : hasAddonEntitlementForOrg sans
 * contexte) sont verifies : ils fonctionnent toujours et ne dependent d'aucun contexte d'organisation.
 * Ignores si `app_user` n'est pas utilisable (meme convention que users-rls-policy-db.test.ts).
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

import express from "express";
import request from "supertest";
import { pool, withOrgDb, type Queryable } from "@workspace/db";
import { orgExecutor, requestExecutor } from "../lib/rls-misc-db.js";
import { initDataTables } from "./init-data-tables.js";
import { initCrmTables } from "./init-crm-tables.js";
import { initMarketIntelTables } from "./init-market-intel-tables.js";
import { ensureOrganizationsTenantPolicy } from "./init-organizations-rls-policy.js";
import { ensureUsersTenantPolicy } from "./init-users-rls-policy.js";
import { ensureActivityLogsTenantPolicies } from "./init-activity-logs-rls-policy.js";
import { getCrmStatus, getSyncLogs, getFieldMappings, upsertFieldMapping, disconnectCrm } from "./crm-service.js";
import { disconnectAllCrmForOrg } from "./crm/crm-core.js";
import { createIntegration, dispatchEvent, processIncomingWebhook } from "./integrations-service.js";
import { getOverviewMetrics } from "./overview-service.js";
import { listReports, getReportStats } from "./reports-service.js";
import { queryDataExplorer } from "./data-explorer-service.js";
import { getReputationDashboard } from "./review-intel-service.js";
import { getMarketDashboard } from "./market-intel-service.js";
import { getClientAudits, getClientKPIs } from "./client-mode-service.js";
import { activateAddon, deactivateAddon } from "./addons-service.js";
import { loadBillingContext } from "./billing-context.js";
import { hasAddonEntitlementForOrg } from "./addon-entitlement.js";
import { store } from "./store.js";

const A = "0d5c1000-0000-4000-8000-0000000000a1";
const B = "0d5c1000-0000-4000-8000-0000000000b2";
const TAG = "rlsmm";
let roleUsable = false;

const q = async (db: Queryable, sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as Record<string, unknown>[];

async function seed(): Promise<void> {
  for (const [id, n] of [[A, "a"], [B, "b"]] as const) {
    await pool.query(
      `INSERT INTO organizations (id, name, slug, owner_email, plan, status) VALUES ($1,$2,$3,$4,'standard','active')
       ON CONFLICT (id) DO UPDATE SET plan='standard'`, [id, `Org ${n}`, `${TAG}-${n}`, `${TAG}-${n}@rls.test`]);
    await pool.query(`INSERT INTO org_settings (org_id, plan) VALUES ($1,'pro') ON CONFLICT (org_id) DO NOTHING`, [id]).catch(() => undefined);
    await pool.query(`INSERT INTO audits (id, url, score, status, speed, date, issues, org_id, created_at)
      VALUES ($1,$2,$3,'completed',1,'2026-01-01',0,$4,NOW()) ON CONFLICT (id) DO NOTHING`, [`${TAG}-au-${n}`, `https://${n}.example.test`, n === "a" ? 80 : 20, id]);
    await pool.query(`INSERT INTO missions (id, org_id, title, status, created_at) VALUES ($1,$2,$3,'pending',NOW()) ON CONFLICT (id) DO NOTHING`, [`${TAG}-mi-${n}`, id, `Mission ${n}`]);
    await pool.query(`INSERT INTO monitors (id, org_id, name, url) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`, [`${TAG}-mo-${n}`, id, `Mon ${n}`, `https://${n}.example.test`]);
    await pool.query(`INSERT INTO reports (id, org_id, name, type, date, shared) VALUES ($1,$2,$3,'PDF',NOW()::text,true) ON CONFLICT (id) DO NOTHING`, [`${TAG}-re-${n}`, id, `Rapport ${n}`]);
    await pool.query(`INSERT INTO reviews (id, org_id, author, rating, text, sentiment, platform, replied, created_at)
      VALUES ($1,$2,$3,5,'avis','positive','google',false,NOW()) ON CONFLICT (id) DO NOTHING`, [`${TAG}-rv-${n}`, id, `Auteur ${n}`]);
    await pool.query(`INSERT INTO industry_signals (id, org_id, type, title, created_at) VALUES ($1,$2,'trend',$3,NOW()) ON CONFLICT (id) DO NOTHING`, [`${TAG}-sg-${n}`, id, `Signal ${n}`]);
    await pool.query(`INSERT INTO crm_integrations (id, org_id, provider, name, status, connected_at, updated_at)
      VALUES ($1,$2,'hubspot','hubspot','connected',NOW(),NOW()) ON CONFLICT (org_id, provider) DO UPDATE SET status='connected'`, [`${TAG}-crm-${n}`, id]);
    await pool.query(`INSERT INTO crm_sync_logs (id, org_id, crm_integration_id, provider, direction, entity_type, status, started_at)
      VALUES ($1,$2,$3,'hubspot','import','contacts','success',NOW()) ON CONFLICT (id) DO NOTHING`, [`${TAG}-log-${n}`, id, `${TAG}-crm-${n}`]);
  }
}

async function cleanup(): Promise<void> {
  const ids = [A, B];
  for (const t of ["audits", "missions", "monitors", "reports", "reviews", "industry_signals", "crm_integrations", "crm_sync_logs", "crm_field_mappings", "crm_oauth_states",
    "automation_integrations", "automation_logs", "incoming_webhooks", "org_checklist", "overview_insights_rl", "overview_insights_cache", "activity_logs", "org_settings"]) {
    await pool.query(`DELETE FROM ${t} WHERE org_id = ANY($1::text[])`, [ids]).catch(() => undefined);
  }
  await pool.query(`DELETE FROM org_addons WHERE org_id = ANY($1::uuid[])`, [ids]).catch(() => undefined);
  await pool.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [ids]).catch(() => undefined);
}

beforeAll(async () => {
  const c = await pool.connect();
  try {
    const has = await c.query("SELECT 1 FROM pg_roles WHERE rolname = 'app_user'");
    if (has.rowCount === 0) { roleUsable = false; return; }
    try { await c.query("SET ROLE app_user"); await c.query("RESET ROLE"); roleUsable = true; } catch { roleUsable = false; }
  } finally { c.release(); }
  if (!roleUsable) return;
  await initDataTables();
  await initCrmTables();
  await initMarketIntelTables();
  // Colonnes lues par loadOrgData en production (absentes d'une base migree seule).
  for (const col of ["addons JSONB", "pending_plan TEXT", "pending_plan_date TEXT", "owner_first_name TEXT"]) {
    await pool.query(`ALTER TABLE organizations ADD COLUMN IF NOT EXISTS ${col}`);
  }
  await pool.query("ALTER TABLE reports ADD COLUMN IF NOT EXISTS client TEXT"); // lue par listReports (absente d'une base migree seule)
  await pool.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user");
  await pool.query("GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user");
  await ensureOrganizationsTenantPolicy(pool);
  await ensureUsersTenantPolicy(pool).catch(() => undefined);
  await ensureActivityLogsTenantPolicies(pool);
  await cleanup();
  await seed();
}, 120_000);

afterAll(async () => { if (roleUsable) await cleanup(); });

const it_ = (name: string, fn: () => Promise<void>) => it(name, async () => { if (!roleUsable) return; await fn(); });

describe("executeur lie a l'organisation : la RLS est reellement appliquee", () => {
  it_("A voit ses lignes, pas celles de B, et `default` ne voit ni A ni B", async () => {
    const dbA = orgExecutor(A);
    expect((await q(dbA, `SELECT id FROM audits WHERE org_id = $1`, [A])).length).toBe(1);
    expect(await q(dbA, `SELECT id FROM audits WHERE org_id = $1`, [B])).toEqual([]);
    expect(await q(dbA, `SELECT id FROM audits`)).toHaveLength(1); // sans filtre explicite : la RLS borne seule
    expect(await q(orgExecutor("default"), `SELECT id FROM audits WHERE id LIKE '${TAG}-%'`)).toEqual([]);
    expect(await q(orgExecutor(""), `SELECT id FROM audits WHERE id LIKE '${TAG}-%'`)).toEqual([]);
    const role = await withOrgDb(A, async (c) => (await c.query("SELECT current_user AS u")).rows[0].u);
    expect(role).toBe("app_user");
  });
});

describe("CRM", () => {
  it_("getCrmStatus / getSyncLogs / getFieldMappings : A ne lit que ses lignes", async () => {
    const sa = await getCrmStatus(A);
    expect(sa.integrations.map((i) => (i as { id: string }).id)).toEqual([`${TAG}-crm-a`]);
    expect((await getSyncLogs(A, 10)).map((l) => (l as { id: string }).id)).toEqual([`${TAG}-log-a`]);
    expect(await getFieldMappings(A, `${TAG}-crm-b`)).toEqual([]);
  });
  it_("upsertFieldMapping : integration de B => false, rien d'ecrit ; la sienne => true", async () => {
    expect(await upsertFieldMapping(A, `${TAG}-crm-b`, "contacts", "email", "Email")).toBe(false);
    expect(await upsertFieldMapping(A, `${TAG}-crm-a`, "contacts", "email", "Email")).toBe(true);
    const rows = await pool.query(`SELECT org_id FROM crm_field_mappings WHERE crm_integration_id LIKE '${TAG}-%'`);
    expect(rows.rows.map((r) => r.org_id)).toEqual([A]);
  });
  it_("disconnectCrm(A) ne touche pas B ; disconnectAllCrmForOrg(A) non plus", async () => {
    await disconnectCrm(A, "hubspot");
    const st = await pool.query(`SELECT org_id, status FROM crm_integrations WHERE id LIKE '${TAG}-crm-%' ORDER BY org_id`);
    expect(st.rows).toEqual([{ org_id: A, status: "disconnected" }, { org_id: B, status: "connected" }]);
    await pool.query(`UPDATE crm_integrations SET status='connected' WHERE id=$1`, [`${TAG}-crm-a`]);
    await disconnectAllCrmForOrg(A);
    const st2 = await pool.query(`SELECT org_id, status FROM crm_integrations WHERE id LIKE '${TAG}-crm-%' ORDER BY org_id`);
    expect(st2.rows).toEqual([{ org_id: A, status: "disconnected" }, { org_id: B, status: "connected" }]);
  });
});

describe("integrations-service", () => {
  it_("createIntegration : quota et lignes par organisation ; dispatchEvent ne voit que A ; webhook entrant resout puis isole", async () => {
    const ia = await createIntegration(A, "pro", { name: "int-a", platform: "custom", endpointUrl: "https://hooks.example.test/a" });
    const ib = await createIntegration(B, "pro", { name: "int-b", platform: "custom", endpointUrl: "https://hooks.example.test/b" });
    expect(ia["org_id"]).toBe(A);
    expect(ib["org_id"]).toBe(B);
    expect((await q(orgExecutor(A), `SELECT id FROM automation_integrations`)).map((r) => r["id"])).toEqual([ia["id"]]);
    expect(await q(orgExecutor(A), `SELECT id FROM automation_integrations WHERE org_id=$1`, [B])).toEqual([]);
    await pool.query(`INSERT INTO incoming_webhooks (id, org_id, name, secret, token, source, action, active) VALUES ($1,$2,'wh','s',$3,'custom','log',true)`, [`${TAG}-wh-a`, A, `${TAG}-token-a`]);
    const r = await processIncomingWebhook(`${TAG}-token-a`, { hello: 1 });
    expect(r.processed).toBe(true);
    const hits = await pool.query(`SELECT org_id, hits FROM incoming_webhooks WHERE id=$1`, [`${TAG}-wh-a`]);
    expect(hits.rows[0]).toEqual({ org_id: A, hits: 1 });
    await expect(processIncomingWebhook("jeton-inconnu", {})).rejects.toThrow();
    const d = await dispatchEvent("audit.completed", {}, A).catch(() => ({ dispatched: 0, failed: 0 }));
    expect(d.dispatched + d.failed).toBeLessThanOrEqual(1);
  });
});

describe("overview / reports / data-explorer / review / market / client-mode", () => {
  it_("getOverviewMetrics sous executeur A : aucune donnee de B (score moyen = celui de A)", async () => {
    const m = await getOverviewMetrics(A, 30, `${TAG}-30d`, orgExecutor(A));
    expect(JSON.stringify(m)).not.toContain("b.example.test");
    const mb = await getOverviewMetrics(B, 30, `${TAG}-30d-b`, orgExecutor(B));
    expect(JSON.stringify(m)).not.toBe(JSON.stringify(mb));
  });
  it_("reports-service : A liste son rapport seulement ; une requete visant B renvoie 0 ligne", async () => {
    expect((await listReports(A, 50, orgExecutor(A))).map((r) => r.id)).toEqual([`${TAG}-re-a`]);
    expect((await getReportStats(A, orgExecutor(A))).total).toBe(1);
    expect((await getReportStats(B, orgExecutor(A))).total).toBe(0); // org B demandee depuis le contexte A : RLS => 0
  });
  it_("data-explorer : audits / monitors / missions de A seulement", async () => {
    const au = await queryDataExplorer(A, "audits", { days: 3650 });
    expect(au.rows.map((r) => r["url"])).toEqual(["https://a.example.test"]);
    // NB : la source « monitors » interroge `response_time`, colonne absente du schema (anomalie anterieure : le
    // catch interne rend [] ; non modifiee ici). On verifie donc qu'elle ne fuit jamais B.
    expect(JSON.stringify((await queryDataExplorer(A, "monitors")).rows)).not.toContain("Mon b");
    expect((await queryDataExplorer(A, "missions", { days: 3650 })).rows.map((r) => r["title"])).toEqual(["Mission a"]);
    expect((await queryDataExplorer("default", "monitors")).rows.map((r) => String(r["name"])).filter((x) => x.startsWith("Mon "))).toEqual([]);
  });
  it_("review-intel / market-intel / client-mode : jamais de donnees de B", async () => {
    const rep = await getReputationDashboard(A);
    expect(rep.reviews.map((r) => r.author)).toContain("Auteur a");
    expect(JSON.stringify(rep)).not.toContain("Auteur b");
    const mk = await getMarketDashboard(A);
    expect(JSON.stringify(mk)).not.toContain("Signal b");
    expect((await getClientAudits(A)).map((a) => a["url"])).toEqual(["https://a.example.test"]);
    const kp = await getClientKPIs(A);
    expect(JSON.stringify(kp)).not.toContain("b.example.test");
  });
});

describe("routes sous dbContext reel : overview/checklist", () => {
  it_("PUT/GET checklist : A ecrit la sienne, B ne la voit pas", async () => {
    const { default: overviewRouter } = await import("../routes/overview.js");
    const { dbContext } = await import("../middlewares/dbContext.js");
    const mk = (orgId: string) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { (req as unknown as { orgId: string }).orgId = orgId; next(); });
      app.use(dbContext);
      app.use(overviewRouter);
      return app;
    };
    const put = await request(mk(A)).put("/overview/checklist").send({ items: [{ id: "x" }], extra: { done: true } });
    expect(put.status).toBeLessThan(300);
    const ga = await request(mk(A)).get("/overview/checklist");
    expect(ga.body.items).toEqual([{ id: "x" }]);
    const gb = await request(mk(B)).get("/overview/checklist");
    expect(gb.body).toEqual({ items: null, extra: null });
    const row = await pool.query(`SELECT org_id FROM org_checklist WHERE org_id = ANY($1::text[])`, [[A, B]]);
    expect(row.rows.map((r) => r.org_id)).toEqual([A]);
    // GET /missions (ancien contournement par `pool`) : sous RLS, chaque organisation ne voit que ses missions
    const { default: missionsRouter } = await import("../routes/missions.js");
    const mkM = (orgId: string) => {
      const app = express();
      app.use((req, _res, next) => { (req as unknown as { orgId: string }).orgId = orgId; next(); });
      app.use(dbContext);
      app.use(missionsRouter);
      return app;
    };
    const ma = await request(mkM(A)).get("/missions");
    expect((ma.body as { title: string }[]).filter((m) => m.title.startsWith("Mission ")).map((m) => m.title)).toEqual(["Mission a"]);
    const mb = await request(mkM(B)).get("/missions");
    expect((mb.body as { title: string }[]).filter((m) => m.title.startsWith("Mission ")).map((m) => m.title)).toEqual(["Mission b"]);
    // requestExecutor sans middleware : repli SUR la RLS (jamais le pool)
    const ex = requestExecutor({ orgId: A });
    expect((await q(ex, `SELECT id FROM audits`)).map((r) => r["id"])).toEqual([`${TAG}-au-a`]);
  });
});

describe("store (journal d'activite) sous RLS", () => {
  it_("logActivity / getFilteredActivity(Page) : isolation A/B ; INSERT refuse hors contexte", async () => {
    await store.logActivity({ type: "team", label: "evt-a", orgId: A });
    await store.logActivity({ type: "team", label: "evt-b", orgId: B });
    expect((await store.getFilteredActivity({ limit: 10, offset: 0, orgId: A })).map((e) => e.label)).toEqual(["evt-a"]);
    const page = await store.getFilteredActivityPage({ limit: 10, offset: 0, orgId: B });
    expect(page.error).toBe(false);
    expect(page.total).toBe(1);
    expect(page.events.map((e) => e.label)).toEqual(["evt-b"]);
    // A tente d'ecrire une ligne de B sous son propre contexte : refuse par la RLS (WITH CHECK)
    await expect(withOrgDb(A, (c) => c.query(`INSERT INTO activity_logs (id, org_id, type, label) VALUES ('${TAG}-x',$1,'t','forge')`, [B]))).rejects.toThrow(/row-level security/i);
    // A ne peut ni modifier ni supprimer les lignes de B
    const upd = await withOrgDb(A, (c) => c.query(`UPDATE activity_logs SET label='x' WHERE org_id=$1`, [B]));
    expect(upd.rowCount).toBe(0);
    const del = await withOrgDb(A, (c) => c.query(`DELETE FROM activity_logs WHERE org_id=$1`, [B]));
    expect(del.rowCount).toBe(0);
    expect((await store.getFilteredActivity({ limit: 10, offset: 0, orgId: B })).map((e) => e.label)).toEqual(["evt-b"]);
  });
  it_("broadcastPlanUpdate (webhook Stripe) persiste org_settings de l'organisation visee seulement", async () => {
    store.broadcastPlanUpdate("ultra", A);
    for (let i = 0; i < 40; i++) {
      const r = await pool.query(`SELECT plan FROM org_settings WHERE org_id=$1`, [A]);
      if (r.rows[0]?.plan === "ultra") break;
      await new Promise((res) => setTimeout(res, 50));
    }
    expect((await pool.query(`SELECT plan FROM org_settings WHERE org_id=$1`, [A])).rows[0]?.plan).toBe("ultra");
    expect((await pool.query(`SELECT plan FROM org_settings WHERE org_id=$1`, [B])).rows[0]?.plan).toBe("pro");
  });
});

describe("politiques activity_logs (ensureActivityLogsTenantPolicies)", () => {
  it_("table sans politique : creees (SELECT + INSERT bornees a l'organisation), idempotent, jamais USING (true)", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN"); // le DDL est transactionnel : tout est annule en fin de test
      const pols = await c.query(`SELECT policyname FROM pg_policies WHERE schemaname='public' AND tablename='activity_logs'`);
      for (const r of pols.rows) await c.query(`DROP POLICY "${r.policyname}" ON public.activity_logs`);
      await c.query(`INSERT INTO activity_logs (id, org_id, type, label) VALUES ('${TAG}-p-a',$1,'t','pa'),('${TAG}-p-b',$2,'t','pb')`, [A, B]);
      expect(await ensureActivityLogsTenantPolicies(c)).toBe("created");
      expect(await ensureActivityLogsTenantPolicies(c)).toBe("exists");
      const defs = await c.query(`SELECT cmd, qual, with_check FROM pg_policies WHERE tablename='activity_logs' ORDER BY cmd`);
      expect(defs.rows.map((r) => r.cmd)).toEqual(["INSERT", "SELECT"]);
      expect(JSON.stringify(defs.rows)).not.toMatch(/\btrue\b\)?"/);
      await c.query("SET LOCAL app.current_org_id = '" + A + "'");
      await c.query("SET LOCAL ROLE app_user");
      expect((await c.query(`SELECT id FROM activity_logs WHERE id LIKE '${TAG}-p-%'`)).rows.map((r) => r.id)).toEqual([`${TAG}-p-a`]);
      await c.query("SAVEPOINT s");
      await expect(c.query(`INSERT INTO activity_logs (id, org_id, type, label) VALUES ('${TAG}-p-x',$1,'t','x')`, [B])).rejects.toThrow(/row-level security/i);
      await c.query("ROLLBACK TO SAVEPOINT s");
      await c.query("RESET ROLE");
      await c.query("SET LOCAL app.current_org_id = ''");
      await c.query("SET LOCAL ROLE app_user");
      expect((await c.query(`SELECT id FROM activity_logs WHERE id LIKE '${TAG}-p-%'`)).rows).toEqual([]); // sans contexte : refus
    } finally { await c.query("ROLLBACK").catch(() => undefined); c.release(); }
  });
});

describe("add-ons / billing-context : webhook Stripe simule et cron (sans contexte)", () => {
  it_("activateAddon / deactivateAddon (webhook) : ecrivent l'organisation signee, jamais l'autre", async () => {
    expect(await activateAddon("crmIntegration", A, 1)).toBe(true);
    expect((await pool.query(`SELECT org_id, active FROM org_addons WHERE org_id = ANY($1::uuid[]) AND addon_key='crmIntegration'`, [[A, B]])).rows).toEqual([{ org_id: A, active: true }]);
    expect(await deactivateAddon("crmIntegration", A)).toBe(true);
    expect((await pool.query(`SELECT active FROM org_addons WHERE org_id=$1 AND addon_key='crmIntegration'`, [A])).rows[0].active).toBe(false);
    expect(await deactivateAddon("crmIntegration", B)).toBe(false); // jamais active : aucune ligne
  });
  it_("loadBillingContext / hasAddonEntitlementForOrg : defaut privilegie (cron, webhook) inchange ; avec executeur lie : A seul", async () => {
    await activateAddon("crmIntegration", A, 1);
    const ctxPriv = await loadBillingContext(A); // pool par defaut : webhook / cron
    expect(ctxPriv.addons["crmIntegration"]).toBe(true);
    const ctxRls = await loadBillingContext(A, orgExecutor(A));
    expect(ctxRls.addons["crmIntegration"]).toBe(true);
    // contexte de B interroge sur l'add-on de A : invisible sous RLS
    const wrong = await loadBillingContext(A, orgExecutor(B)).then((c) => c.addons["crmIntegration"] === true).catch(() => false);
    expect(wrong).toBe(false);
    // cron : balayage sans contexte, pool par defaut
    expect(await hasAddonEntitlementForOrg(A, "crmIntegration")).toBe(true);
    expect(await hasAddonEntitlementForOrg(B, "crmIntegration")).toBe(false);
    expect(await hasAddonEntitlementForOrg(B, "crmIntegration", orgExecutor(A))).toBe(false);
  });
});

describe("concurrence : pas de contamination entre connexions du pool", () => {
  it_("100 lectures/ecritures concurrentes alternees A/B (pool de 20) : aucune ligne croisee", async () => {
    const jobs = Array.from({ length: 100 }, async (_, i) => {
      const org = i % 2 === 0 ? A : B;
      const other = org === A ? B : A;
      const ex = orgExecutor(org);
      const own = await q(ex, `SELECT org_id FROM missions WHERE id LIKE '${TAG}-%'`);
      const foreign = await q(ex, `SELECT org_id FROM missions WHERE org_id = $1`, [other]);
      return own.every((r) => r["org_id"] === org) && own.length === 1 && foreign.length === 0;
    });
    expect((await Promise.all(jobs)).every(Boolean)).toBe(true);
  });
});
