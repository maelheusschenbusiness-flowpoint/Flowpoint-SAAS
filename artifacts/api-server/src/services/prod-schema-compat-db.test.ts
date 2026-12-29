/**
 * Compatibilite avec le SCHEMA REEL de production (instantane DDL du 19/12/2026, 155 tables, aucune donnee).
 *
 * Charge l'instantane dans une base vierge, execute la chaine COMPLETE du depot (`pnpm run migrate` :
 * init-*.ts + fichiers SQL + migrations de reconciliation 029+), puis verifie :
 *   1. aucune erreur ; 2. aucune perte : tables, colonnes, index, contraintes, politiques RLS de la production
 *   sont tous conserves (les AJOUTS sont tolerees : la production a recu depuis des tables creees par le code de
 *   demarrage, #631/#632...) ; 3. idempotence : un second `migrate` ne change plus rien ; 4. rapport des differences.
 * Le test est ignore sans droit CREATEDB / sans pnpm.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { migrateFunnelEvents } from "./migrate-funnel-events.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const API_DIR = path.resolve(HERE, "../..");
const FIXTURE = path.join(API_DIR, "tests-fixtures/prod-schema-2026-12-19.sql");
const BASE_URL = process.env["DATABASE_URL"];
const DB = `fp_prodschema_${randomUUID().slice(0, 8)}`;

/** Differences de DEFINITION tolerees (cle `kind:objet`) ; tout autre changement de definition fait echouer. */
const EXPECTED_DEFINITION_CHANGES = new Set<string>([
  // init-monitors.ts leve NOT NULL / DEFAULT sur monitors.uptime (comportement existant de Flowpoint, assouplissement).
  "columns:monitors.uptime",
]);
/** Durcissement existant de migrate (init-rls-migration) : RLS active + FORCE sur des tables dont la production n'avait pas FORCE. */
const isRlsHardening = (before: string, after: string) => {
  const [be, bf] = before.split("|"), [ae, af] = after.split("|");
  // la protection ne baisse jamais : RLS activee reste activee ; FORCE ne passe jamais de true a false
  return ae === "true" && (be !== "true" || bf === "false" || af === "true") && !(bf === "true" && af === "false");
};

let admin: pg.Client | null = null;
let ready = false;
let pool: pg.Pool | null = null;
let url = "";

type Catalog = Record<"tables" | "columns" | "indexes" | "constraints" | "policies" | "rls", Map<string, string>>;

async function catalog(p: pg.Pool): Promise<Catalog> {
  const m = (rows: Array<{ k: string; v: string }>) => new Map(rows.map((r) => [r.k, r.v]));
  const q = async (sql: string) => (await p.query<{ k: string; v: string }>(sql)).rows;
  return {
    tables: m(await q(`SELECT tablename AS k, '' AS v FROM pg_tables WHERE schemaname='public'`)),
    columns: m(await q(`SELECT table_name||'.'||column_name AS k, data_type||'|'||is_nullable AS v FROM information_schema.columns WHERE table_schema='public'`)),
    indexes: m(await q(`SELECT indexname AS k, indexdef AS v FROM pg_indexes WHERE schemaname='public'`)),
    constraints: m(await q(`SELECT c.conrelid::regclass::text||'.'||c.conname AS k, pg_get_constraintdef(c.oid) AS v
                              FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='public'`)),
    policies: m(await q(`SELECT tablename||'.'||policyname AS k, cmd||'|'||COALESCE(qual,'')||'|'||COALESCE(with_check,'')||'|'||roles::text AS v FROM pg_policies WHERE schemaname='public'`)),
    rls: m(await q(`SELECT relname AS k, relrowsecurity::text||'|'||relforcerowsecurity::text AS v FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r'`)),
  };
}

function runMigrate(): string {
  return execFileSync("pnpm", ["run", "migrate"], {
    cwd: API_DIR, encoding: "utf8", timeout: 240_000, stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env, DATABASE_URL: url, NODE_ENV: "test", FP_RECONCILE_MIGRATIONS: "apply", FP_RECONCILE_OWNER_EMAIL_UNIQUE: "apply", FP_MIGRATIONS_STRICT: "1",
      JWT_SECRET: "ci-jwt-secret-pour-verification-automatique-32c", SESSION_SECRET: "ci-session-secret-pour-verification-automatique",
      ADMIN_KEY: "ci-admin-key-pour-verification-automatique-32car", STRIPE_TEST_MODE: "true",
    },
  });
}

beforeAll(async () => {
  if (!BASE_URL) return;
  try {
    execFileSync("pnpm", ["--version"], { stdio: "ignore" });
    admin = new pg.Client({ connectionString: BASE_URL });
    await admin.connect();
    const ok = (await admin.query(`SELECT rolcreatedb OR rolsuper AS ok FROM pg_roles WHERE rolname = current_user`)).rows[0]?.ok === true;
    if (!ok) return;
    await admin.query(`CREATE DATABASE "${DB}"`);
    const u = new URL(BASE_URL); u.pathname = `/${DB}`; url = u.toString();
    pool = new pg.Pool({ connectionString: url, max: 2 });
    // Roles Supabase (cluster) + stubs du schema auth que referencent les politiques de production.
    for (const r of ["app_user", "anon", "authenticated", "service_role", "authenticator", "supabase_admin"]) {
      await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${r}') THEN CREATE ROLE ${r} NOLOGIN; END IF; END $$`);
    }
    await pool.query(`CREATE SCHEMA IF NOT EXISTS auth;
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS 'SELECT NULL::uuid';
      CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS 'SELECT NULL::text';
      CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS 'SELECT NULL::jsonb'`);
    let ddl = readFileSync(FIXTURE, "utf8");
    const major = Number((await pool.query(`SHOW server_version_num`)).rows[0].server_version_num) / 10000 | 0;
    if (major < 17) ddl = ddl.split("\n").filter((l) => !/^GRANT MAINTAIN /.test(l)).join("\n"); // privilege PostgreSQL 17
    await pool.query(ddl);
    // Le registre de production contenait ces deux lignes.
    await pool.query(`INSERT INTO schema_migrations (migration_id) VALUES ('missing-production-tables-v3'), ('fix-org-uuid-relations-v1') ON CONFLICT DO NOTHING`);
    ready = true;
  } catch (e) { console.warn("[prod-schema-compat] ignore :", (e as Error).message); ready = false; }
}, 120_000);

afterAll(async () => {
  await pool?.end().catch(() => undefined);
  if (admin) { await admin.query(`DROP DATABASE IF EXISTS "${DB}" WITH (FORCE)`).catch(() => undefined); await admin.end().catch(() => undefined); }
});

describe("schema reel de production (19/12/2026) + chaine de migrations du depot", () => {
  it("l'instantane charge 155 tables", async (ctx) => {
    if (!ready) return ctx.skip();
    expect((await pool!.query(`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'`)).rows[0].n).toBe(155);
  });

  it("migrate s'execute sans erreur, ne perd rien, ne change aucune definition inattendue, puis est idempotent", async (ctx) => {
    if (!ready) return ctx.skip();
    // Régression Render TEST : le DDL seul masquait la réduction de la liste de 019.
    // Insérer les cinq étapes récentes, chacune licite selon la contrainte historique 021.
    const recent = ["signup_submitted", "signup_failed", "checkout_payment_failed", "payment_succeeded", "payment_failed"];
    for (const etape of recent) {
      await pool!.query(`INSERT INTO public.funnel_events
        (etape, visiteur_id, plan, source, cle_idempotence, utm_source, utm_medium, utm_campaign)
        VALUES ($1, 'fp-test-reconcile', 'standard', 'direct', $2, 'test', 'test', 'replay')`,
        [etape, `fixture-funnel:${etape}`]);
    }
    const funnelRows = async () => (await pool!.query(`SELECT * FROM public.funnel_events ORDER BY id`)).rows;
    const historyBefore = await funnelRows();
    expect(historyBefore).toHaveLength(recent.length);
    const before = await catalog(pool!);
    const out1 = runMigrate();
    expect(out1).toContain("Migration successful");
    const after1 = await catalog(pool!);
    expect(await funnelRows(), "historique funnel après migration").toEqual(historyBefore);

    const lost: string[] = [], changed: string[] = [], added: Record<string, number> = {};
    let hardened = 0;
    for (const kind of Object.keys(before) as Array<keyof Catalog>) {
      for (const [k, v] of before[kind]) {
        if (!after1[kind].has(k)) lost.push(`${kind}:${k}`);
        else if (after1[kind].get(k) !== v) {
          if (kind === "rls" && isRlsHardening(v, after1[kind].get(k)!)) hardened++;
          else if (!EXPECTED_DEFINITION_CHANGES.has(`${kind}:${k}`)) changed.push(`${kind}:${k}`);
        }
      }
      added[kind] = [...after1[kind].keys()].filter((k) => !before[kind].has(k)).length;
    }
    writeFileSync(path.join(os.tmpdir(), "prod-schema-compat-report.json"), JSON.stringify({ lost, changed, added, rlsForceAjoute: hardened }, null, 2));
    console.log("[prod-schema-compat] ajouts", JSON.stringify(added), "| RLS renforcee sur", hardened, "tables | perdus", lost.length, "| definitions modifiees", changed.length);
    expect(lost, "objets de production PERDUS").toEqual([]);
    expect(changed, "definitions de production MODIFIEES (non attendues)").toEqual([]);

    // les migrations de reconciliation sont enregistrees, les deux lignes de production conservees
    const ledger = (await pool!.query(`SELECT migration_id FROM schema_migrations`)).rows.map((r) => r.migration_id as string);
    expect(ledger).toEqual(expect.arrayContaining(["missing-production-tables-v3", "fix-org-uuid-relations-v1",
      "reconcile-029-organizations-billing-state-columns", "reconcile-034-organizations-owner-email-unique"]));
    expect((await pool!.query(`SELECT to_regclass('public.ai_credit_refunds') IS NOT NULL AS ok`)).rows[0].ok).toBe(true);

    // idempotence : un second migrate ne change plus rien
    const out2 = runMigrate();
    expect(out2).toContain("Migration successful");
    const after2 = await catalog(pool!);
    expect(await funnelRows(), "historique funnel après rejeu").toEqual(historyBefore);
    for (const kind of Object.keys(after1) as Array<keyof Catalog>) {
      expect([...after2[kind]].sort(), `${kind} apres rejeu`).toEqual([...after1[kind]].sort());
    }
  }, 600_000);

  it("funnel : ancienne table non contrainte, étape inconnue refusée sans perte, puis rétablissement du CHECK", async (ctx) => {
    if (!ready) return ctx.skip();
    // Base isolée créée par beforeAll, jamais la base de CI principale ni Render.
    await pool!.query("ALTER TABLE public.funnel_events DROP CONSTRAINT IF EXISTS funnel_events_etape_check");
    await pool!.query("INSERT INTO public.funnel_events (etape, cle_idempotence) VALUES ('unknown_legacy_stage', 'fixture-unknown-stage')");
    const snapshot = async () => (await pool!.query("SELECT * FROM public.funnel_events ORDER BY id")).rows;
    const constraint = async () => (await pool!.query(`SELECT convalidated, pg_get_constraintdef(oid) AS def
      FROM pg_constraint WHERE conrelid='public.funnel_events'::regclass AND conname='funnel_events_etape_check'`)).rows;
    const before = await snapshot();
    const dir = new URL("../../migrations/", import.meta.url);
    await expect(migrateFunnelEvents(pool!, dir)).rejects.toMatchObject({ code: "23514" });
    expect(await snapshot()).toEqual(before);
    expect(await constraint()).toEqual([]);
    // Retirer UNIQUEMENT la ligne synthétique créée par ce test.
    await pool!.query("DELETE FROM public.funnel_events WHERE cle_idempotence='fixture-unknown-stage'");
    const known = await snapshot();
    await migrateFunnelEvents(pool!, dir);
    expect(await snapshot()).toEqual(known);
    expect(await constraint()).toEqual([expect.objectContaining({ convalidated: true, def: expect.stringContaining("payment_failed") })]);
    await expect(pool!.query("INSERT INTO public.funnel_events (etape) VALUES ('unknown_legacy_stage')")).rejects.toMatchObject({ code: "23514" });
    await migrateFunnelEvents(pool!, dir);
    expect(await snapshot()).toEqual(known);
  });
});
