/**
 * ensureRlsCoveragePolicies sur base reelle : reparation des politiques defectueuses,
 * idempotence, et effet reel sous app_user. Ignore si app_user n'est pas utilisable.
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";
vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
import { pool, withOrgDb } from "@workspace/db";
import { ensureRlsCoveragePolicies } from "./init-rls-coverage-policies.js";

const A = "0d5c0000-0000-4000-8000-0000000000c1";
const B = "0d5c0000-0000-4000-8000-0000000000c2";
let usable = false;
const created: string[] = [];

async function ensureTable(name: string, ddl: string) {
  const r = await pool.query(`SELECT to_regclass('public.${name}') IS NOT NULL AS e`);
  if (!r.rows[0].e) { await pool.query(ddl); created.push(name); }
  await pool.query(`ALTER TABLE public.${name} ENABLE ROW LEVEL SECURITY`);
  await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.${name} TO app_user`);
}

beforeAll(async () => {
  if ((await pool.query("SELECT 1 FROM pg_roles WHERE rolname='app_user'")).rowCount === 0) await pool.query("CREATE ROLE app_user NOLOGIN");
  const c = await pool.connect();
  try { await c.query("SET ROLE app_user"); await c.query("RESET ROLE"); usable = true; } catch { usable = false; } finally { c.release(); }
  if (!usable) return;
  await ensureTable("usage_events", `CREATE TABLE usage_events (id BIGSERIAL PRIMARY KEY, org_id TEXT NOT NULL, kind TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await ensureTable("sellers", `CREATE TABLE sellers (id TEXT PRIMARY KEY, seller_code TEXT)`);
  await ensureTable("google_product_connections", `CREATE TABLE google_product_connections (id TEXT PRIMARY KEY, org_id TEXT NOT NULL)`);
  await ensureTable("billing_events", `CREATE TABLE billing_events (id TEXT PRIMARY KEY, org_id TEXT NOT NULL)`);
});

afterAll(async () => {
  for (const t of created) await pool.query(`DROP TABLE IF EXISTS public.${t}`);
  await pool.query(`DELETE FROM usage_events WHERE org_id = ANY($1::text[])`, [[A, B]]).catch(() => {});
});

describe("ensureRlsCoveragePolicies", () => {
  it("repare : GUC errone, USING true vendeurs, WITH CHECK true, commande manquante ; idempotent", async (ctx) => {
    if (!usable) return ctx.skip();
    // etats defectueux reproduits
    await pool.query(`DROP POLICY IF EXISTS usage_events_org_isolation ON usage_events`);
    await pool.query(`CREATE POLICY usage_events_org_isolation ON usage_events
      USING (org_id = current_setting('app.org_id', true)) WITH CHECK (org_id = current_setting('app.org_id', true))`);
    await pool.query(`DROP POLICY IF EXISTS sellers_app_user_all ON sellers`);
    await pool.query(`CREATE POLICY sellers_app_user_all ON sellers FOR ALL TO app_user USING (true) WITH CHECK (true)`);
    await pool.query(`DROP POLICY IF EXISTS tenant_insert ON google_product_connections`);
    await pool.query(`CREATE POLICY tenant_insert ON google_product_connections FOR INSERT WITH CHECK (true)`);
    await pool.query(`DROP POLICY IF EXISTS tenant_select ON billing_events`);
    await pool.query(`DROP POLICY IF EXISTS tenant_insert ON billing_events`);
    await pool.query(`DROP POLICY IF EXISTS tenant_update ON billing_events`);
    await pool.query(`DROP POLICY IF EXISTS tenant_delete ON billing_events`);
    await pool.query(`CREATE POLICY tenant_select ON billing_events FOR SELECT USING (COALESCE(org_id::text,'default') = current_setting('app.current_org_id', true))`);

    // AVANT : usage_events illisible (compteur de quota a 0) sous app_user
    await pool.query(`INSERT INTO usage_events (org_id, kind) VALUES ($1,'k'),($2,'k')`, [A, B]);
    expect((await withOrgDb(A, (c) => c.query(`SELECT count(*)::int AS n FROM usage_events WHERE org_id = $1`, [A]))).rows[0].n).toBe(0);

    const r = await ensureRlsCoveragePolicies(pool);
    expect(r.errors).toEqual([]);
    expect(r.applied.join("|")).toMatch(/usage_events.*realignee/);
    expect(r.applied.join("|")).toMatch(/sellers_app_user_all supprimee/);
    expect(r.applied.join("|")).toMatch(/google_product_connections: tenant_insert resserree/);
    expect(r.applied).toEqual(expect.arrayContaining(["billing_events: tenant_insert", "billing_events: tenant_update", "billing_events: tenant_delete"]));

    // APRES : A lit A seul ; sellers ferme ; insertion inter-org refusee
    const own = await withOrgDb(A, (c) => c.query(`SELECT org_id FROM usage_events WHERE org_id = ANY($1::text[])`, [[A, B]]));
    expect(own.rows.map((x) => x.org_id)).toEqual([A]);
    expect((await withOrgDb(A, (c) => c.query(`SELECT count(*)::int AS n FROM sellers`))).rows[0].n).toBe(0);
    const gpc = await pool.query(`SELECT with_check FROM pg_policies WHERE tablename='google_product_connections' AND policyname='tenant_insert'`);
    expect(gpc.rows[0].with_check).toContain("app.current_org_id");
    const cmds = await pool.query(`SELECT DISTINCT cmd FROM pg_policies WHERE tablename='billing_events' ORDER BY cmd`);
    expect(cmds.rows.map((x) => x.cmd)).toEqual(["DELETE", "INSERT", "SELECT", "UPDATE"]);

    // idempotence : 2e passage = rien a faire sur ces tables
    const r2 = await ensureRlsCoveragePolicies(pool);
    expect(r2.errors).toEqual([]);
    expect(r2.applied.filter((x) => /usage_events|sellers|google_product_connections|billing_events/.test(x))).toEqual([]);
  });
});
