/**
 * Migrations de reconciliation 029-034 (Test-Replit -> Flowpoint) sur une VRAIE base PostgreSQL.
 *
 * Chaque scenario cree une base temporaire isolee qui reproduit l'etat PRODUCTION (organizations avec
 * current_period_end/cancel_at_period_end, index org_idem present, ledger a 2 lignes, donnees de demonstration),
 * puis verifie : aucune perte (comptes + empreinte md5 des colonnes d'origine), rejeu idempotent, retour arriere
 * puis rejeu, refus propre en cas de doublon owner_email, refus d'un fichier modifie apres application.
 * Sans base joignable ou sans droit CREATEDB, les tests sont ignores (comme les autres tests *-db).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  applyReconcileMigrations, RECONCILE_MIGRATIONS, ReconcileDuplicateOwnerEmailError, OWNER_EMAIL_INDEX,
} from "./reconcile-migrations.js";

const MIG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");
const BASE_URL = process.env["DATABASE_URL"];
const RUN = randomUUID().slice(0, 8);

let admin: pg.Client | null = null;
let canCreate = false;
const created: string[] = [];

function urlFor(db: string): string {
  const u = new URL(BASE_URL!);
  u.pathname = `/${db}`;
  return u.toString();
}

beforeAll(async () => {
  if (!BASE_URL) return;
  try {
    admin = new pg.Client({ connectionString: BASE_URL });
    await admin.connect();
    const r = await admin.query(`SELECT rolcreatedb OR rolsuper AS ok FROM pg_roles WHERE rolname = current_user`);
    canCreate = r.rows[0]?.ok === true;
  } catch { canCreate = false; }
});
afterAll(async () => {
  if (admin) {
    for (const db of created) await admin.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
});

const PROD_SCHEMA = `
CREATE TABLE organizations (
  id UUID PRIMARY KEY, name TEXT NOT NULL DEFAULT '', slug TEXT NOT NULL DEFAULT '', owner_user_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active', plan TEXT NOT NULL DEFAULT 'standard', stripe_customer_id TEXT,
  stripe_subscription_id TEXT, subscription_status TEXT, trial_ends_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), owner_email TEXT NOT NULL DEFAULT '',
  current_period_end TIMESTAMPTZ, cancel_at_period_end BOOLEAN NOT NULL DEFAULT false);
CREATE TABLE ai_usage_logs (id TEXT PRIMARY KEY, org_id UUID NOT NULL, feature TEXT NOT NULL DEFAULT '',
  credits_used NUMERIC NOT NULL DEFAULT 0, idempotency_key TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE UNIQUE INDEX ai_usage_logs_org_idem_uidx ON ai_usage_logs (org_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TABLE ai_credit_purchases (id TEXT PRIMARY KEY, org_id UUID NOT NULL, credits INTEGER NOT NULL DEFAULT 0);
CREATE TABLE activity_logs (id TEXT PRIMARY KEY, org_id TEXT NOT NULL DEFAULT 'default', type TEXT NOT NULL DEFAULT 'misc');
ALTER TABLE activity_logs ENABLE ROW LEVEL SECURITY;
CREATE TABLE schema_migrations (id SERIAL PRIMARY KEY, migration_id TEXT UNIQUE NOT NULL, executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), checksum TEXT);
INSERT INTO schema_migrations (migration_id) VALUES ('missing-production-tables-v3'), ('fix-org-uuid-relations-v1');
`;

const SEED = `
INSERT INTO organizations (id, name, slug, owner_user_id, status, plan, stripe_subscription_id, subscription_status, owner_email, current_period_end, cancel_at_period_end)
SELECT gen_random_uuid(), 'Org '||g, 'org-'||g, 'u'||g, 'active', 'pro',
       CASE WHEN g%4=1 THEN NULL ELSE 'sub_'||g END,
       (ARRAY['active','trialing','past_due','canceled'])[1+g%4],
       CASE WHEN g%10=0 THEN '' ELSE 'Owner'||g||'@Exemple.fr' END, NOW()+interval '10 days', g%7=0
  FROM generate_series(1,120) g;
INSERT INTO organizations (id, name, owner_user_id, status, owner_email) VALUES (gen_random_uuid(),'Supprimee','u','deleted','owner1@exemple.fr');
INSERT INTO ai_usage_logs (id, org_id, feature, credits_used, idempotency_key)
SELECT 'aul_'||g, (SELECT id FROM organizations ORDER BY slug, id LIMIT 1 OFFSET g%40), 'seo', 1, 'k'||g FROM generate_series(1,400) g;
INSERT INTO ai_credit_purchases (id, org_id, credits) SELECT 'acp_'||row_number() OVER (), id, 100 FROM organizations LIMIT 20;
INSERT INTO activity_logs (id, org_id, type) SELECT 'al_'||g, 'org'||(g%10), 'x' FROM generate_series(1,200) g;
`;

// Colonnes d'ORIGINE uniquement : les nouvelles colonnes ne doivent pas changer l'empreinte des donnees existantes.
const SNAPSHOT = `
SELECT 'organizations' AS t, count(*)::int AS n, md5(string_agg((id,name,slug,owner_user_id,status,plan,stripe_subscription_id,subscription_status,owner_email,current_period_end,cancel_at_period_end)::text,'|' ORDER BY id)) AS h FROM organizations
UNION ALL SELECT 'ai_usage_logs', count(*)::int, md5(string_agg((id,org_id,feature,credits_used,idempotency_key)::text,'|' ORDER BY id)) FROM ai_usage_logs
UNION ALL SELECT 'ai_credit_purchases', count(*)::int, md5(string_agg((id,org_id,credits)::text,'|' ORDER BY id)) FROM ai_credit_purchases
UNION ALL SELECT 'activity_logs', count(*)::int, md5(string_agg((id,org_id,type)::text,'|' ORDER BY id)) FROM activity_logs`;

async function prodLikeDb(): Promise<{ url: string; pool: pg.Pool; snap: () => Promise<string>; done: () => Promise<void> }> {
  const db = `fp_mig_${RUN}_${created.length}`;
  await admin!.query(`CREATE DATABASE "${db}"`);
  created.push(db);
  const url = urlFor(db);
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  await pool.query(PROD_SCHEMA);
  await pool.query(SEED);
  return {
    url, pool,
    snap: async () => JSON.stringify((await pool.query(SNAPSHOT)).rows),
    done: async () => { await pool.end(); },
  };
}

const ids = RECONCILE_MIGRATIONS.map((m) => m.id);
const exists = async (pool: pg.Pool, sql: string) => (await pool.query(sql)).rows[0]?.x;
const downs: Array<[string, string[]]> = [
  ["034_organizations_owner_email_unique.down.sql", []],
  ["033_sso_providers_provider_nullable.down.sql", []],
  ["032_ai_usage_logs_idempotency_org_scope.down.sql", []],
  ["031_ai_credit_refunds.down.sql", ["-v", "confirm_drop_ai_credit_refunds=yes"]],
  ["030_organizations_past_due_since.down.sql", ["-v", "confirm_drop_past_due_since=yes"]],
  ["029_organizations_billing_state_columns.down.sql", ["-v", "confirm_drop_watermark=yes"]],
];
function psql(url: string, file: string, extra: string[] = []): string {
  return execFileSync("psql", [url, "-X", "-q", "-v", "ON_ERROR_STOP=1", ...extra, "-f", path.join(MIG_DIR, "rollback", file)], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
let psqlOk = true;
try { execFileSync("psql", ["--version"], { stdio: "ignore" }); } catch { psqlOk = false; }

describe("reconciliation 029-034 : base simulant la production", () => {
  it("applique sans perte, rejoue de facon idempotente, puis revient en arriere et rejoue", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    try {
      const before = await d.snap();
      const first = await applyReconcileMigrations(d.pool, { dir: MIG_DIR });
      expect(first.map((r) => [r.id, r.outcome])).toEqual(ids.map((i) => [i, "applied"]));
      expect(await d.snap()).toBe(before);

      // objets attendus
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM information_schema.columns WHERE table_name='organizations' AND column_name IN ('last_subscription_event_at','past_due_since','cancel_at','addons')`)).toBe(4);
      expect(await exists(d.pool, `SELECT to_regclass('public.ai_credit_refunds') IS NOT NULL AS x`)).toBe(true);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM pg_policies WHERE tablename='ai_credit_refunds'`)).toBe(4);
      expect(await exists(d.pool, `SELECT indisvalid AS x FROM pg_index WHERE indexrelid = to_regclass('public.${OWNER_EMAIL_INDEX}')`)).toBe(true);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM schema_migrations`)).toBe(2 + ids.length);
      // backfill 030 : uniquement les past_due
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM organizations WHERE past_due_since IS NOT NULL AND subscription_status IS DISTINCT FROM 'past_due'`)).toBe(0);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM organizations WHERE subscription_status='past_due' AND past_due_since IS NULL`)).toBe(0);
      // l'index org_idem preexistant n'est pas touche, aucune quarantaine creee
      expect(await exists(d.pool, `SELECT to_regclass('public.ai_usage_logs_idempotency_quarantine') IS NULL AS x`)).toBe(true);

      // rejeu : rien d'applique, rien ne change (la date past_due_since n'est pas repoussee)
      const stamp = await exists(d.pool, `SELECT max(past_due_since)::text AS x FROM organizations`);
      const replay = await applyReconcileMigrations(d.pool, { dir: MIG_DIR });
      expect(replay.every((r) => r.outcome === "already-applied")).toBe(true);
      expect(await exists(d.pool, `SELECT max(past_due_since)::text AS x FROM organizations`)).toBe(stamp);
      expect(await d.snap()).toBe(before);

      if (!psqlOk) return;
      // retour arriere (garde-fous : refus sans confirmation)
      expect(() => psql(d.url, "031_ai_credit_refunds.down.sql")).toThrow();
      for (const [f, extra] of downs) psql(d.url, f, extra);
      expect(await exists(d.pool, `SELECT to_regclass('public.ai_credit_refunds') IS NULL AS x`)).toBe(true);
      expect(await exists(d.pool, `SELECT to_regclass('public.${OWNER_EMAIL_INDEX}') IS NULL AS x`)).toBe(true);
      // colonnes preexistantes en production CONSERVEES, colonnes ajoutees retirees
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM information_schema.columns WHERE table_name='organizations' AND column_name IN ('current_period_end','cancel_at_period_end')`)).toBe(2);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM information_schema.columns WHERE table_name='organizations' AND column_name IN ('last_subscription_event_at','past_due_since')`)).toBe(0);
      expect(await exists(d.pool, `SELECT to_regclass('public.ai_usage_logs_org_idem_uidx') IS NOT NULL AS x`)).toBe(true);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM schema_migrations`)).toBe(2);
      expect(await d.snap()).toBe(before);
      // rejeu apres retour arriere
      const again = await applyReconcileMigrations(d.pool, { dir: MIG_DIR });
      expect(again.every((r) => r.outcome === "applied")).toBe(true);
      expect(await d.snap()).toBe(before);
    } finally { await d.done(); }
  }, 60_000);

  it("031 down refuse de supprimer une table non vide sans allow_nonempty", async (ctx) => {
    if (!canCreate || !psqlOk) return ctx.skip();
    const d = await prodLikeDb();
    try {
      await applyReconcileMigrations(d.pool, { dir: MIG_DIR });
      const org = (await d.pool.query(`SELECT id FROM organizations LIMIT 1`)).rows[0].id;
      await d.pool.query(`INSERT INTO ai_credit_refunds (refund_id, purchase_id, org_id, refund_amount_cents, status) VALUES ('re_1','acp_1',$1,500,'applied')`, [org]);
      expect(() => psql(d.url, "031_ai_credit_refunds.down.sql", ["-v", "confirm_drop_ai_credit_refunds=yes"])).toThrow();
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM ai_credit_refunds`)).toBe(1);
      psql(d.url, "031_ai_credit_refunds.down.sql", ["-v", "confirm_drop_ai_credit_refunds=yes", "-v", "allow_nonempty=yes"]);
      expect(await exists(d.pool, `SELECT to_regclass('public.ai_credit_refunds') IS NULL AS x`)).toBe(true);
    } finally { await d.done(); }
  }, 60_000);

  it("mode report : n'applique rien", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    try {
      const r = await applyReconcileMigrations(d.pool, { dir: MIG_DIR, mode: "report" });
      expect(r.every((x) => x.outcome === "pending")).toBe(true);
      expect(await exists(d.pool, `SELECT to_regclass('public.ai_credit_refunds') IS NULL AS x`)).toBe(true);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM schema_migrations`)).toBe(2);
    } finally { await d.done(); }
  }, 60_000);
});

describe("034 owner_email : doublons", () => {
  it("echoue proprement, ne supprime ni ne modifie rien, n'enregistre pas 034, puis passe une fois corrige", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    try {
      // meme adresse a la casse pres, deux organisations actives ; l'organisation supprimee et les '' sont hors index
      await d.pool.query(`INSERT INTO organizations (id, name, status, owner_email) VALUES (gen_random_uuid(),'Doublon A','active','Dup@Exemple.fr'), (gen_random_uuid(),'Doublon B','active','dup@exemple.fr')`);
      const before = await d.snap();
      await expect(applyReconcileMigrations(d.pool, { dir: MIG_DIR })).rejects.toBeInstanceOf(ReconcileDuplicateOwnerEmailError);
      expect(await d.snap()).toBe(before);
      expect(await exists(d.pool, `SELECT to_regclass('public.${OWNER_EMAIL_INDEX}') IS NULL AS x`)).toBe(true);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM schema_migrations WHERE migration_id = 'reconcile-034-organizations-owner-email-unique'`)).toBe(0);
      // 029-033 (additives) sont, elles, appliquees : echec isole a 034
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM schema_migrations WHERE migration_id LIKE 'reconcile-03%' OR migration_id LIKE 'reconcile-029%'`)).toBe(5);
      try { await applyReconcileMigrations(d.pool, { dir: MIG_DIR }); } catch (e) {
        // le message ne contient aucune adresse e-mail
        expect((e as Error).message).not.toMatch(/exemple\.fr/i);
        expect((e as Error).message).toMatch(/1 adresse/);
      }
      // mode skip : ne bloque pas, n'applique pas
      const skipped = await applyReconcileMigrations(d.pool, { dir: MIG_DIR, onDuplicateOwnerEmail: "skip" });
      expect(skipped.find((r) => r.id.includes("034"))?.outcome).toBe("skipped");
      // correction humaine : une des deux passe en deleted (jamais fait par la migration)
      await d.pool.query(`UPDATE organizations SET status='deleted' WHERE name='Doublon B'`);
      const ok = await applyReconcileMigrations(d.pool, { dir: MIG_DIR });
      expect(ok.find((r) => r.id.includes("034"))?.outcome).toBe("applied");
      // l'index fait respecter l'unicite (casse ignoree), mais pas pour '' ni pour les supprimees
      await expect(d.pool.query(`INSERT INTO organizations (id, name, status, owner_email) VALUES (gen_random_uuid(),'C','active','DUP@exemple.FR')`)).rejects.toMatchObject({ code: "23505" });
      await d.pool.query(`INSERT INTO organizations (id, name, status, owner_email) VALUES (gen_random_uuid(),'E1','active',''), (gen_random_uuid(),'E2','active','')`);
    } finally { await d.done(); }
  }, 60_000);

  it("recupere un index INVALIDE laisse par une construction CONCURRENTLY interrompue", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    try {
      await d.pool.query(`INSERT INTO organizations (id, name, status, owner_email) VALUES (gen_random_uuid(),'A','active','x@y.fr'), (gen_random_uuid(),'B','active','X@y.fr')`);
      await expect(d.pool.query(`CREATE UNIQUE INDEX CONCURRENTLY ${OWNER_EMAIL_INDEX} ON organizations (lower(owner_email)) WHERE owner_email <> ''`)).rejects.toMatchObject({ code: "23505" });
      expect(await exists(d.pool, `SELECT indisvalid AS x FROM pg_index WHERE indexrelid = to_regclass('public.${OWNER_EMAIL_INDEX}')`)).toBe(false);
      await d.pool.query(`UPDATE organizations SET status='deleted' WHERE name='B'`);
      const r = await applyReconcileMigrations(d.pool, { dir: MIG_DIR, only: ids.filter((i) => i.includes("034")) });
      expect(r[0]?.outcome).toBe("applied");
      expect(await exists(d.pool, `SELECT indisvalid AS x FROM pg_index WHERE indexrelid = to_regclass('public.${OWNER_EMAIL_INDEX}')`)).toBe(true);
      expect(await exists(d.pool, `SELECT pg_get_expr(indpred, indrelid) LIKE '%deleted%' AS x FROM pg_index WHERE indexrelid = to_regclass('public.${OWNER_EMAIL_INDEX}')`)).toBe(true);
    } finally { await d.done(); }
  }, 60_000);
});

describe("029-034 : garde-fous du registre", () => {
  it("refuse un fichier modifie apres application (checksum)", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    try {
      await applyReconcileMigrations(d.pool, { dir: MIG_DIR, only: [ids[0]!] });
      await d.pool.query(`UPDATE schema_migrations SET checksum = 'autre' WHERE migration_id = $1`, [ids[0]]);
      await expect(applyReconcileMigrations(d.pool, { dir: MIG_DIR, only: [ids[0]!] })).rejects.toThrow(/MODIFIE apres application/);
    } finally { await d.done(); }
  }, 60_000);

  it("032 met en quarantaine les doublons (aucune suppression) quand l'index manque", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    try {
      await d.pool.query(`DROP INDEX ai_usage_logs_org_idem_uidx`);
      const org = (await d.pool.query(`SELECT id FROM organizations LIMIT 1`)).rows[0].id;
      await d.pool.query(`INSERT INTO ai_usage_logs (id, org_id, feature, credits_used, idempotency_key, created_at) VALUES ('dup_a',$1,'seo',3,'KDUP', NOW()-interval '2 hours'), ('dup_b',$1,'seo',3,'KDUP', NOW())`, [org]);
      const n = (await d.pool.query(`SELECT count(*)::int AS n FROM ai_usage_logs`)).rows[0].n;
      await applyReconcileMigrations(d.pool, { dir: MIG_DIR, only: ids.filter((i) => i.includes("032")) });
      expect((await d.pool.query(`SELECT count(*)::int AS n FROM ai_usage_logs`)).rows[0].n).toBe(n);
      const q = await d.pool.query(`SELECT log_id, kept_log_id FROM ai_usage_logs_idempotency_quarantine`);
      expect(q.rows).toEqual([{ log_id: "dup_b", kept_log_id: "dup_a" }]);
      expect((await d.pool.query(`SELECT idempotency_key, idempotency_key_quarantined FROM ai_usage_logs WHERE id='dup_b'`)).rows[0]).toEqual({ idempotency_key: null, idempotency_key_quarantined: "KDUP" });
      expect(await exists(d.pool, `SELECT to_regclass('public.ai_usage_logs_org_idem_uidx') IS NOT NULL AS x`)).toBe(true);
    } finally { await d.done(); }
  }, 60_000);

  it("033 leve le NOT NULL legacy de sso_providers.provider sans perdre de donnees", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    try {
      await d.pool.query(`CREATE TABLE sso_providers (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, provider TEXT NOT NULL)`);
      await d.pool.query(`INSERT INTO sso_providers VALUES ('s1','o1','okta')`);
      await applyReconcileMigrations(d.pool, { dir: MIG_DIR, only: ids.filter((i) => i.includes("033")) });
      expect(await exists(d.pool, `SELECT is_nullable = 'YES' AS x FROM information_schema.columns WHERE table_name='sso_providers' AND column_name='provider'`)).toBe(true);
      expect((await d.pool.query(`SELECT provider FROM sso_providers`)).rows).toEqual([{ provider: "okta" }]);
    } finally { await d.done(); }
  }, 60_000);
});

describe("base de test migree par `pnpm run migrate`", () => {
  it("toutes les migrations 029-034 sont deja enregistrees et rejouables sans effet", async (ctx) => {
    if (!BASE_URL) return ctx.skip();
    const pool = new pg.Pool({ connectionString: BASE_URL, max: 2 });
    try {
      const has = await pool.query(`SELECT to_regclass('public.organizations') IS NOT NULL AS ok`).catch(() => null);
      if (!has?.rows[0]?.ok) return ctx.skip();
      const reg = await pool.query(`SELECT count(*)::int AS n FROM schema_migrations WHERE migration_id LIKE 'reconcile-%'`).catch(() => null);
      if (!reg || reg.rows[0].n === 0) return ctx.skip(); // base non migree par ce depot
      const r = await applyReconcileMigrations(pool, { dir: MIG_DIR });
      expect(r.every((x) => x.outcome === "already-applied")).toBe(true);
    } finally { await pool.end(); }
  });
});
