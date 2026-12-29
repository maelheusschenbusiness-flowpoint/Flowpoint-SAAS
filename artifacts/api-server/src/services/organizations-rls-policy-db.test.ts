/**
 * Politique RLS `organizations` pour `app_user` — tests sur base REELLE.
 *
 * Reproduit le defaut identifie avant tout GRANT en production : sous le role
 * `app_user`, `organizations` (RLS activee, aucune politique) paraissait vide.
 * `getPlanForOrg` retombait alors sur `org_settings.plan` et lisait une
 * organisation `ultra` comme `standard`.
 *
 * Les tests exigent un role `app_user` utilisable (SET ROLE) : ils sont ignores
 * sinon (meme convention que pg-pool-optimization-db.test.ts).
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));
vi.mock("./store.js", () => ({
  store: { broadcast: vi.fn(), logActivity: vi.fn().mockResolvedValue(undefined), me: { plan: "standard" } },
}));

import { pool, withOrgDb } from "@workspace/db";
import { getPlanForOrg } from "../middlewares/rateLimiter.js";
import { ensureOrganizationsTenantPolicy, ORGANIZATIONS_POLICY_NAME } from "./init-organizations-rls-policy.js";

const ORG_ULTRA = "0d5c0000-0000-4000-8000-0000000000a1";
const ORG_PRO = "0d5c0000-0000-4000-8000-0000000000a2";
const ORG_LEGACY_MISMATCH = ORG_ULTRA; // ultra dans organizations, standard dans org_settings (cas de production)

let roleUsable = false;

async function dropPolicy() {
  await pool.query(`DROP POLICY IF EXISTS ${ORGANIZATIONS_POLICY_NAME} ON public.organizations`);
}

async function seedOrg(id: string, plan: string, settingsPlan: string) {
  await pool.query(
    `INSERT INTO organizations (id, name, slug, owner_user_id, owner_email, plan, status)
     VALUES ($1, $2, $3, 'u-test', $4, $5, 'active')
     ON CONFLICT (id) DO UPDATE SET plan = EXCLUDED.plan`,
    [id, `Org ${id.slice(-2)}`, `rls-pol-${id.slice(-2)}`, `rls-pol-${id.slice(-2)}@example.test`, plan],
  );
  await pool.query(
    `INSERT INTO org_settings (org_id, plan) VALUES ($1, $2)
     ON CONFLICT (org_id) DO UPDATE SET plan = EXCLUDED.plan`,
    [id, settingsPlan],
  );
}

beforeAll(async () => {
  const c = await pool.connect();
  try {
    await c.query("SELECT 1 FROM pg_roles WHERE rolname = 'app_user'");
    const has = await c.query("SELECT 1 FROM pg_roles WHERE rolname = 'app_user'");
    if (has.rowCount === 0) await c.query("CREATE ROLE app_user NOLOGIN");
    await c.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user");
    await c.query("ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY");
    await c.query("ALTER TABLE public.org_settings ENABLE ROW LEVEL SECURITY");
    try { await c.query("SET ROLE app_user"); await c.query("RESET ROLE"); roleUsable = true; }
    catch { roleUsable = false; }
  } finally { c.release(); }
  if (!roleUsable) return;
  // org_settings : politiques tenant standard (comme en production).
  for (const [name, cmd] of [
    ["tenant_select", "FOR SELECT USING"], ["tenant_insert", "FOR INSERT WITH CHECK"],
    ["tenant_update", "FOR UPDATE USING"], ["tenant_delete", "FOR DELETE USING"],
  ] as const) {
    await pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='org_settings' AND policyname='${name}') THEN
        CREATE POLICY ${name} ON public.org_settings ${cmd} (COALESCE(org_id::text, 'default') = current_setting('app.current_org_id', true));
      END IF; END $$`);
  }
  await seedOrg(ORG_ULTRA, "ultra", "standard");
  await seedOrg(ORG_PRO, "pro", "pro");
});

afterAll(async () => {
  await pool.query(`DELETE FROM org_settings WHERE org_id = ANY($1::text[])`, [[ORG_ULTRA, ORG_PRO]]);
  await pool.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[ORG_ULTRA, ORG_PRO]]);
  await dropPolicy();
});

describe("organizations sous app_user", () => {
  it("SANS la politique : la table parait vide et le forfait ultra est lu standard (defaut reproduit)", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    await dropPolicy();
    const seen = await withOrgDb(ORG_LEGACY_MISMATCH, (c) => c.query(`SELECT count(*)::int AS n FROM organizations`));
    expect(seen.rows[0].n).toBe(0);
    expect(await getPlanForOrg(ORG_LEGACY_MISMATCH)).toBe("standard");
  });

  it("AVEC la politique : le forfait ultra est lu ultra, pro reste pro", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    expect(await ensureOrganizationsTenantPolicy(pool)).toBe("created");
    expect(await getPlanForOrg(ORG_ULTRA)).toBe("ultra");
    expect(await getPlanForOrg(ORG_PRO)).toBe("pro");
  });

  it("est idempotente", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    await ensureOrganizationsTenantPolicy(pool);
    expect(await ensureOrganizationsTenantPolicy(pool)).toBe("exists");
  });

  it("n'expose QUE la ligne de l'organisation courante", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    await ensureOrganizationsTenantPolicy(pool);
    const own = await withOrgDb(ORG_PRO, (c) => c.query(`SELECT id::text FROM organizations`));
    expect(own.rows.map((r) => r.id)).toEqual([ORG_PRO]);
    const other = await withOrgDb(ORG_PRO, (c) => c.query(`SELECT id FROM organizations WHERE id = $1`, [ORG_ULTRA]));
    expect(other.rowCount).toBe(0);
  });

  it("sans contexte d'organisation : 0 ligne", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    await ensureOrganizationsTenantPolicy(pool);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL ROLE app_user");
      const r = await c.query(`SELECT count(*)::int AS n FROM organizations`);
      await c.query("ROLLBACK");
      expect(r.rows[0].n).toBe(0);
    } finally { c.release(); }
  });

  it("lecture seule : aucune ecriture possible sous app_user", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    await ensureOrganizationsTenantPolicy(pool);
    const r = await withOrgDb(ORG_PRO, (c) => c.query(`UPDATE organizations SET plan = 'ultra' WHERE id = $1`, [ORG_PRO]));
    expect(r.rowCount).toBe(0);
    const plan = await pool.query(`SELECT plan FROM organizations WHERE id = $1`, [ORG_PRO]);
    expect(plan.rows[0].plan).toBe("pro");
  });

  it("la connexion privilegiee (pool) voit toujours toutes les lignes", async () => {
    const r = await pool.query(`SELECT count(*)::int AS n FROM organizations WHERE id = ANY($1::uuid[])`, [[ORG_ULTRA, ORG_PRO]]);
    expect(r.rows[0].n).toBe(2);
  });
});
