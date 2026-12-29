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
import { cpSync, mkdtempSync, appendFileSync } from "node:fs";
import os from "node:os";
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
  ["036_billing_details.down.sql", ["-v", "confirm_drop_billing_details=yes"]],
  ["035_pending_signups_language.down.sql", ["-v", "confirm_drop_pending_signups_language=yes"]],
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
      const first = await applyReconcileMigrations(d.pool, { dir: MIG_DIR, enableOwnerEmailUnique: true });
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
      const replay = await applyReconcileMigrations(d.pool, { dir: MIG_DIR, enableOwnerEmailUnique: true });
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
      const again = await applyReconcileMigrations(d.pool, { dir: MIG_DIR, enableOwnerEmailUnique: true });
      expect(again.every((r) => r.outcome === "applied")).toBe(true);
      expect(await d.snap()).toBe(before);
    } finally { await d.done(); }
  }, 60_000);

  it("031 down refuse de supprimer une table non vide sans allow_nonempty", async (ctx) => {
    if (!canCreate || !psqlOk) return ctx.skip();
    const d = await prodLikeDb();
    try {
      await applyReconcileMigrations(d.pool, { dir: MIG_DIR, enableOwnerEmailUnique: true });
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
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM information_schema.columns WHERE table_name='schema_migrations'`)).toBe(4); // inchange (pas de duration_ms)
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
      await expect(applyReconcileMigrations(d.pool, { dir: MIG_DIR, enableOwnerEmailUnique: true })).rejects.toBeInstanceOf(ReconcileDuplicateOwnerEmailError);
      expect(await d.snap()).toBe(before);
      expect(await exists(d.pool, `SELECT to_regclass('public.${OWNER_EMAIL_INDEX}') IS NULL AS x`)).toBe(true);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM schema_migrations WHERE migration_id = 'reconcile-034-organizations-owner-email-unique'`)).toBe(0);
      // 029-033 (additives) sont, elles, appliquees : echec isole a 034
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM schema_migrations WHERE migration_id LIKE 'reconcile-03%' OR migration_id LIKE 'reconcile-029%'`)).toBe(5);
      try { await applyReconcileMigrations(d.pool, { dir: MIG_DIR, enableOwnerEmailUnique: true }); } catch (e) {
        // le message ne contient aucune adresse e-mail
        expect((e as Error).message).not.toMatch(/exemple\.fr/i);
        expect((e as Error).message).toMatch(/1 adresse/);
      }
      // correction humaine : une des deux passe en deleted (jamais fait par la migration)
      await d.pool.query(`UPDATE organizations SET status='deleted' WHERE name='Doublon B'`);
      const ok = await applyReconcileMigrations(d.pool, { dir: MIG_DIR, enableOwnerEmailUnique: true });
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
      const r = await applyReconcileMigrations(d.pool, { dir: MIG_DIR, enableOwnerEmailUnique: true, only: ids.filter((i) => i.includes("034")) });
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
      // La base partagee ne doit pas garder l'effet de 034 (index unique) : d'autres suites (A-06 d'activation
      // concurrente) creent volontairement deux organisations pour un meme proprietaire. Etat restitue en sortie.
      const before034 = (await pool.query(
        `SELECT (SELECT count(*)::int FROM pg_indexes WHERE indexname = $1) AS idx,
                (SELECT count(*)::int FROM schema_migrations WHERE migration_id = 'reconcile-034-organizations-owner-email-unique') AS led`,
        [OWNER_EMAIL_INDEX])).rows[0];
      try {
        const r = await applyReconcileMigrations(pool, { dir: MIG_DIR, enableOwnerEmailUnique: true });
        // 034 est dormante par defaut : tout le reste est deja enregistre
        expect(r.filter((x) => !x.id.includes("034")).every((x) => x.outcome === "already-applied")).toBe(true);
      } finally {
        if (before034.idx === 0) await pool.query(`DROP INDEX IF EXISTS public.${OWNER_EMAIL_INDEX}`);
        if (before034.led === 0) await pool.query(`DELETE FROM schema_migrations WHERE migration_id = 'reconcile-034-organizations-owner-email-unique'`);
      }
    } finally { await pool.end(); }
  });
});


describe("mode report : strictement lecture seule", () => {
  async function readOnlyPool(url: string) { return new pg.Pool({ connectionString: url, max: 2, options: "-c default_transaction_read_only=on" }); }

  it("registre absent, ancien (sans checksum) ou complet : aucune ecriture, meme sous session READ ONLY", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    const ro = await readOnlyPool(d.url);
    try {
      // sanity : la session READ ONLY refuse bien une ecriture
      await expect(ro.query(`CREATE TABLE zz (a int)`)).rejects.toThrow(/read-only/);
      // 1. registre ancien : sans checksum ni duree, ligne sans checksum (aucun UPDATE ne doit etre tente)
      await d.pool.query(`ALTER TABLE schema_migrations DROP COLUMN checksum`);
      let r = await applyReconcileMigrations(ro, { dir: MIG_DIR, mode: "report" });
      expect(r.every((x) => x.outcome === "pending")).toBe(true);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM information_schema.columns WHERE table_name='schema_migrations'`)).toBe(3);
      // 2. registre absent
      await d.pool.query(`DROP TABLE schema_migrations`);
      r = await applyReconcileMigrations(ro, { dir: MIG_DIR, mode: "report" });
      expect(r.every((x) => x.outcome === "pending")).toBe(true);
      expect(await exists(d.pool, `SELECT to_regclass('public.schema_migrations') IS NULL AS x`)).toBe(true);
      // 3. registre complet avec ligne sans checksum : reste sans checksum (pas de UPDATE)
      await applyReconcileMigrations(d.pool, { dir: MIG_DIR, only: [ids[0]!] });
      await d.pool.query(`UPDATE schema_migrations SET checksum = NULL WHERE migration_id = $1`, [ids[0]]);
      r = await applyReconcileMigrations(ro, { dir: MIG_DIR, mode: "report" });
      expect(r[0]?.outcome).toBe("already-applied");
      expect(await exists(d.pool, `SELECT checksum IS NULL AS x FROM schema_migrations WHERE migration_id = '${ids[0]}'`)).toBe(true);
    } finally { await ro.end(); await d.done(); }
  }, 60_000);

  it("le mode apply, lui, ecrit (et echoue sous session READ ONLY)", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    const ro = new pg.Pool({ connectionString: d.url, max: 2, options: "-c default_transaction_read_only=on" });
    try {
      await expect(applyReconcileMigrations(ro, { dir: MIG_DIR })).rejects.toThrow();
    } finally { await ro.end(); await d.done(); }
  }, 60_000);
});

describe("serialisation, interruption et 034", () => {
  it("deux runners concurrents : un seul applique, l'autre attend puis voit tout « deja applique »", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    try {
      const opts = { dir: MIG_DIR, enableOwnerEmailUnique: true };
      const [a, b] = await Promise.all([applyReconcileMigrations(d.pool, opts), applyReconcileMigrations(d.pool, opts)]);
      const applied = [...a, ...b].filter((r) => r.outcome === "applied").length;
      expect(applied).toBe(ids.length);               // chaque migration appliquee exactement une fois
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM schema_migrations WHERE migration_id LIKE 'reconcile-%'`)).toBe(ids.length);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM pg_locks WHERE locktype='advisory'`)).toBe(0); // verrous liberes
    } finally { await d.done(); }
  }, 60_000);

  it("verrou detenu par un autre runner : echec net apres lockTimeoutMs, rien n'est ecrit ; reussit apres liberation", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    const holder = await d.pool.connect();
    try {
      await holder.query(`SELECT pg_advisory_lock(hashtext('flowpoint:reconcile-migrations')::bigint)`);
      await expect(applyReconcileMigrations(d.pool, { dir: MIG_DIR, lockTimeoutMs: 600 })).rejects.toThrow(/verrou des migrations indisponible/);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM schema_migrations`)).toBe(2);
      await holder.query(`SELECT pg_advisory_unlock(hashtext('flowpoint:reconcile-migrations')::bigint)`);
      const r = await applyReconcileMigrations(d.pool, { dir: MIG_DIR });
      expect(r.filter((x) => x.outcome === "applied")).toHaveLength(ids.length - 1); // 034 dormante
    } finally { holder.release(); await d.done(); }
  }, 60_000);

  it("034 est dormante par defaut, et un registre ancien (sans checksum/duree) est complete sans erreur", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    try {
      await d.pool.query(`ALTER TABLE schema_migrations DROP COLUMN checksum`);
      const r = await applyReconcileMigrations(d.pool, { dir: MIG_DIR });
      expect(r.find((x) => x.id.includes("034"))).toMatchObject({ outcome: "skipped", detail: "dormante" });
      expect(await exists(d.pool, `SELECT to_regclass('public.${OWNER_EMAIL_INDEX}') IS NULL AS x`)).toBe(true);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM schema_migrations WHERE duration_ms IS NOT NULL AND checksum IS NOT NULL`)).toBe(ids.length - 1);
    } finally { await d.done(); }
  }, 60_000);

  it("034 n'efface JAMAIS un index valide : conforme => adopte (meme oid) ; different => erreur, index intact", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const only034 = { dir: MIG_DIR, enableOwnerEmailUnique: true, only: ids.filter((i) => i.includes("034")) };
    // conforme, cree a la main (hors registre)
    let d = await prodLikeDb();
    try {
      await d.pool.query(`CREATE UNIQUE INDEX ${OWNER_EMAIL_INDEX} ON organizations (lower(owner_email)) WHERE owner_email IS NOT NULL AND owner_email <> '' AND status IS DISTINCT FROM 'deleted'`);
      const oid = await exists(d.pool, `SELECT to_regclass('public.${OWNER_EMAIL_INDEX}')::oid::text AS x`);
      const r = await applyReconcileMigrations(d.pool, only034);
      expect(r[0]).toMatchObject({ outcome: "applied", detail: "index conforme preexistant" });
      expect(await exists(d.pool, `SELECT to_regclass('public.${OWNER_EMAIL_INDEX}')::oid::text AS x`)).toBe(oid);
    } finally { await d.done(); }
    // valide mais different (sans predicat 'deleted', et sur owner_email brut)
    d = await prodLikeDb();
    try {
      await d.pool.query(`CREATE UNIQUE INDEX ${OWNER_EMAIL_INDEX} ON organizations (owner_email) WHERE owner_email <> ''`);
      const oid = await exists(d.pool, `SELECT to_regclass('public.${OWNER_EMAIL_INDEX}')::oid::text AS x`);
      await expect(applyReconcileMigrations(d.pool, only034)).rejects.toThrow(/definition differe/);
      expect(await exists(d.pool, `SELECT to_regclass('public.${OWNER_EMAIL_INDEX}')::oid::text AS x`)).toBe(oid);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM schema_migrations WHERE migration_id LIKE 'reconcile-034%'`)).toBe(0);
    } finally { await d.done(); }
  }, 60_000);

  it("une migration qui echoue en cours de route est annulee en bloc et n'est pas enregistree", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    const tmp = mkdtempSync(path.join(os.tmpdir(), "fp-mig-"));
    try {
      cpSync(MIG_DIR, tmp, { recursive: true });
      appendFileSync(path.join(tmp, "031_ai_credit_refunds.sql"), "\nSELECT 1/0;\n");
      await expect(applyReconcileMigrations(d.pool, { dir: tmp })).rejects.toThrow(/031.*transaction annulee/);
      expect(await exists(d.pool, `SELECT to_regclass('public.ai_credit_refunds') IS NULL AS x`)).toBe(true);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM schema_migrations WHERE migration_id LIKE 'reconcile-031%'`)).toBe(0);
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM schema_migrations WHERE migration_id LIKE 'reconcile-029%' OR migration_id LIKE 'reconcile-030%'`)).toBe(2); // etapes precedentes conservees
      expect(await exists(d.pool, `SELECT count(*)::int AS x FROM pg_locks WHERE locktype='advisory'`)).toBe(0);
    } finally { await d.done(); }
  }, 60_000);

  it("035 ajoute pending_signups.language (NULL), sans toucher aux donnees", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    try {
      await d.pool.query(`CREATE TABLE pending_signups (token TEXT PRIMARY KEY, email TEXT NOT NULL)`);
      await d.pool.query(`INSERT INTO pending_signups VALUES ('t1','a@b.fr')`);
      await applyReconcileMigrations(d.pool, { dir: MIG_DIR, only: ids.filter((i) => i.includes("035")) });
      expect((await d.pool.query(`SELECT token, email, language FROM pending_signups`)).rows).toEqual([{ token: "t1", email: "a@b.fr", language: null }]);
      if (psqlOk) {
        psql(d.url, "035_pending_signups_language.down.sql", ["-v", "confirm_drop_pending_signups_language=yes"]);
        expect(await exists(d.pool, `SELECT count(*)::int AS x FROM information_schema.columns WHERE table_name='pending_signups' AND column_name='language'`)).toBe(0);
      }
    } finally { await d.done(); }
  }, 60_000);
});

describe("036 billing_details (collecte de facturation au paiement)", () => {
  it("036 ajoute pending_signups.billing_details et organizations.billing_details (NULL), sans toucher aux donnees ; retour arriere confirme", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    try {
      await d.pool.query(`CREATE TABLE pending_signups (token TEXT PRIMARY KEY, email TEXT NOT NULL)`);
      await d.pool.query(`INSERT INTO pending_signups VALUES ('t1','a@b.fr')`);
      const orgsBefore = (await d.pool.query(`SELECT count(*)::int AS n FROM organizations`)).rows[0].n;
      await applyReconcileMigrations(d.pool, { dir: MIG_DIR, only: ids.filter((i) => i.includes("036")) });
      expect((await d.pool.query(`SELECT token, email, billing_details FROM pending_signups`)).rows).toEqual([{ token: "t1", email: "a@b.fr", billing_details: null }]);
      expect((await d.pool.query(`SELECT count(*)::int AS n FROM organizations WHERE billing_details IS NOT NULL`)).rows[0].n).toBe(0);
      expect((await d.pool.query(`SELECT count(*)::int AS n FROM organizations`)).rows[0].n).toBe(orgsBefore);
      // rejeu : sans effet
      const replay = await applyReconcileMigrations(d.pool, { dir: MIG_DIR, only: ids.filter((i) => i.includes("036")) });
      expect(replay.every((r) => r.outcome === "already-applied")).toBe(true);
      if (psqlOk) {
        expect(() => psql(d.url, "036_billing_details.down.sql")).toThrow(); // refuse sans confirmation
        psql(d.url, "036_billing_details.down.sql", ["-v", "confirm_drop_billing_details=yes"]);
        expect(await exists(d.pool, `SELECT count(*)::int AS x FROM information_schema.columns WHERE column_name='billing_details' AND table_name IN ('pending_signups','organizations')`)).toBe(0);
      }
    } finally { await d.done(); }
  }, 60_000);
});

describe("tools/migration-preflight.mjs", () => {
  const SCRIPT = path.resolve(MIG_DIR, "../../../tools/migration-preflight.mjs");
  function preflight(url: string, args: string[], envExtra: Record<string, string> = {}): { code: number; out: string } {
    try {
      const out = execFileSync("node", [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, DATABASE_URL: url, ...envExtra }, stdio: ["ignore", "pipe", "pipe"] });
      return { code: 0, out };
    } catch (e) { const x = e as { status: number; stdout: string; stderr: string }; return { code: x.status, out: `${x.stdout}${x.stderr}` }; }
  }
  const tables = async (p: pg.Pool) => JSON.stringify((await p.query(`SELECT relname, reltuples FROM pg_class WHERE relnamespace='public'::regnamespace ORDER BY 1`)).rows)
    + JSON.stringify((await p.query(`SELECT (SELECT count(*) FROM organizations) o, (SELECT count(*) FROM schema_migrations) m`)).rows);

  it("exige un nom d'environnement de la liste blanche et n'affiche jamais la chaine de connexion", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    try {
      expect(preflight(d.url, []).code).toBe(1);
      expect(preflight(d.url, ["--env", "staging"]).code).toBe(1);
      const r = preflight(d.url, ["--env", "local"]);
      const u = new URL(d.url);
      for (const secret of [u.password, u.username + "@", u.host, u.pathname.slice(1), "postgresql://"]) {
        if (secret) expect(r.out.includes(secret), `fuite : ${secret}`).toBe(false);
      }
      expect(r.out).toContain("prouvee");
      // erreur de connexion : message generique, sans hote
      const bad = preflight("postgresql://nope:secret@127.0.0.1:1/x", ["--env", "test"]);
      expect(bad.code).toBe(1);
      expect(bad.out).not.toMatch(/secret|127\.0\.0\.1|nope/);
    } finally { await d.done(); }
  }, 60_000);

  it("ne modifie rien (catalogue, comptes, registre inchanges)", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    try {
      const before = await tables(d.pool);
      const r = preflight(d.url, ["--env", "local"]);
      expect([0, 2]).toContain(r.code);
      expect(await tables(d.pool)).toBe(before);
    } finally { await d.done(); }
  }, 60_000);

  it("role soumis a la RLS => BLOCK / NO-GO (code 2)", async (ctx) => {
    if (!canCreate || !admin) return ctx.skip();
    const d = await prodLikeDb();
    const role = `fp_pf_${RUN}`;
    try {
      await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'pw' NOSUPERUSER NOBYPASSRLS`);
      await d.pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}; GRANT USAGE ON SCHEMA public TO ${role}`);
      const u = new URL(d.url); u.username = role; u.password = "pw";
      const r = preflight(u.toString(), ["--env", "local"]);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/\[BLOCK\] role de connexion/);
    } finally { await d.done(); await admin.query(`DROP OWNED BY ${role}`).catch(() => undefined); await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined); }
  }, 60_000);

  it("tout WARN est NO-GO ; l'ecart avec un instantane fourni est NO-GO", async (ctx) => {
    if (!canCreate) return ctx.skip();
    const d = await prodLikeDb();
    const snap = path.join(os.tmpdir(), `fp-snap-${RUN}.json`);
    try {
      expect(preflight(d.url, ["--env", "local", "--dump-schema", snap]).code).toBe(0);
      expect(preflight(d.url, ["--env", "local", "--schema-snapshot", snap]).code).toBe(0);
      await d.pool.query(`ALTER TABLE ai_credit_purchases DROP COLUMN credits`);
      const r = preflight(d.url, ["--env", "local", "--schema-snapshot", snap]);
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/\[WARN \] ecart avec l'instantane/);
      // WARN seul (doublons d'idempotence IA que 032 mettrait en quarantaine)
      const d2 = await prodLikeDb();
      try {
        await d2.pool.query(`DROP INDEX ai_usage_logs_org_idem_uidx`);
        const org = (await d2.pool.query(`SELECT id FROM organizations LIMIT 1`)).rows[0].id;
        await d2.pool.query(`INSERT INTO ai_usage_logs (id, org_id, idempotency_key) VALUES ('x1',$1,'K'),('x2',$1,'K')`, [org]);
        const w = preflight(d2.url, ["--env", "local"]);
        expect(w.out).toMatch(/\[WARN \] 032/);
        expect(w.code).toBe(2);
      } finally { await d2.done(); }
    } finally { await d.done(); }
  }, 90_000);
});
