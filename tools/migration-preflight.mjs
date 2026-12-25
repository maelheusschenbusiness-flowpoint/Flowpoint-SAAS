#!/usr/bin/env node
/**
 * migration-preflight.mjs — pré-contrôle LECTURE SEULE avant les migrations de réconciliation 029-034.
 *
 * Ne modifie RIEN : session PostgreSQL en `default_transaction_read_only = on`, uniquement des SELECT.
 * N'imprime AUCUNE donnée personnelle (ni e-mail, ni identifiant) : uniquement des compteurs et des états.
 * Le mot de passe de l'URL n'est jamais affiché.
 *
 * Usage :
 *   DATABASE_URL=postgresql://... node tools/migration-preflight.mjs
 *   node tools/migration-preflight.mjs --url postgresql://... [--json]
 *
 * Codes de sortie : 0 = GO (rien de bloquant) ; 2 = BLOQUANT (ne pas appliquer, voir le détail) ; 1 = erreur technique.
 * Voir docs/MIGRATIONS-RECONCILIATION.md.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.resolve(here, "../artifacts/api-server");
const require = createRequire(path.join(apiDir, "package.json"));
const { Client } = require("pg");

const args = process.argv.slice(2);
const argVal = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const asJson = args.includes("--json");
const url = argVal("--url") || process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL (ou --url) requis."); process.exit(1); }

const MIGRATIONS = [
  ["reconcile-029-organizations-billing-state-columns", "029_organizations_billing_state_columns.sql"],
  ["reconcile-030-organizations-past-due-since", "030_organizations_past_due_since.sql"],
  ["reconcile-031-ai-credit-refunds", "031_ai_credit_refunds.sql"],
  ["reconcile-032-ai-usage-logs-idempotency-org-scope", "032_ai_usage_logs_idempotency_org_scope.sql"],
  ["reconcile-033-sso-providers-provider-nullable", "033_sso_providers_provider_nullable.sql"],
  ["reconcile-034-organizations-owner-email-unique", "034_organizations_owner_email_unique.sql"],
];

const rows = []; // { niveau: OK|INFO|WARN|BLOCK, controle, detail }
const add = (niveau, controle, detail) => rows.push({ niveau, controle, detail });

function maskUrl(u) { return u.replace(/\/\/[^@/]*@/, "//***@"); }

const client = new Client({ connectionString: url, application_name: "fp-migration-preflight", statement_timeout: 30000 });
const q = async (sql, params) => (await client.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0] ?? {};

try {
  await client.connect();
  await client.query("SET default_transaction_read_only = on");
  await client.query("SET lock_timeout = '2s'");

  const v = await one("SELECT current_setting('server_version') AS v, current_database() AS db, current_user AS usr");
  add("INFO", "connexion", `base=${v.db} role=${v.usr} PostgreSQL ${v.v} (${maskUrl(url)})`);
  const role = await one("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
  add(role.rolsuper || role.rolbypassrls ? "OK" : "WARN", "role de connexion",
    role.rolsuper || role.rolbypassrls ? "ignore RLS (BYPASSRLS/superuser) : comme le serveur" : "role soumis à RLS : lire les tables peut renvoyer 0 ligne, résultats incomplets");

  // Tables et colonnes
  const t = await one(`SELECT to_regclass('public.organizations') IS NOT NULL AS org, to_regclass('public.ai_usage_logs') IS NOT NULL AS aul,
                              to_regclass('public.ai_credit_purchases') IS NOT NULL AS acp, to_regclass('public.activity_logs') IS NOT NULL AS al,
                              to_regclass('public.schema_migrations') IS NOT NULL AS led, to_regclass('public.sso_providers') IS NOT NULL AS sso,
                              to_regclass('public.ai_credit_refunds') IS NOT NULL AS refunds`);
  if (!t.org) add("BLOCK", "table organizations", "ABSENTE : base inattendue, ne rien appliquer");
  const cols = new Set((await q(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='organizations'`)).map((r) => r.column_name));
  const idType = (await one(`SELECT data_type FROM information_schema.columns WHERE table_schema='public' AND table_name='organizations' AND column_name='id'`)).data_type;
  add(idType === "uuid" ? "OK" : "BLOCK", "organizations.id", `type ${idType ?? "absent"} (uuid requis pour la FK de ai_credit_refunds)`);
  for (const c of ["owner_email", "status", "subscription_status"]) {
    if (!cols.has(c)) add("BLOCK", `organizations.${c}`, "colonne absente (prérequis)");
  }
  const target = ["last_subscription_event_at", "current_period_end", "cancel_at_period_end", "cancel_at", "addons", "pending_plan",
    "pending_plan_date", "owner_first_name", "owner_last_name", "website", "past_due_since"];
  const present = target.filter((c) => cols.has(c));
  const missing = target.filter((c) => !cols.has(c));
  add("INFO", "029/030 colonnes organizations", `présentes : ${present.join(", ") || "aucune"} | à ajouter : ${missing.join(", ") || "aucune"}`);
  add(t.refunds ? "INFO" : "INFO", "031 ai_credit_refunds", t.refunds ? "table déjà présente (no-op)" : "absente : sera créée (table vide, aucune donnée concernée)");
  if (!t.refunds && !t.org) add("BLOCK", "031", "organizations absente");

  // 030 : impact du backfill
  if (cols.has("subscription_status")) {
    const pd = await one(`SELECT count(*)::int AS n FROM organizations WHERE subscription_status = 'past_due'`
      + (cols.has("past_due_since") ? ` AND past_due_since IS NULL` : ``));
    add(pd.n > 0 ? "WARN" : "OK", "030 backfill past_due", `${pd.n} organisation(s) past_due sans date : leur grace (3 j par défaut) démarrera à l'application`);
  }

  // 032 : idempotence IA
  if (t.aul) {
    const idx = await one(`SELECT to_regclass('public.ai_usage_logs_org_idem_uidx') IS NOT NULL AS ok`);
    const hasKey = (await one(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='ai_usage_logs' AND column_name='idempotency_key'`)).n > 0;
    if (idx.ok) add("OK", "032 index ai_usage_logs_org_idem_uidx", "déjà présent : la migration sera un no-op");
    else if (!hasKey) add("INFO", "032 idempotency_key", "colonne absente : sera ajoutée, aucun doublon possible");
    else {
      const d = await one(`SELECT count(*)::int AS groupes, COALESCE(sum(n - 1), 0)::int AS lignes_a_mettre_en_quarantaine
                             FROM (SELECT count(*) AS n FROM ai_usage_logs WHERE idempotency_key IS NOT NULL GROUP BY org_id, idempotency_key HAVING count(*) > 1) d`);
      add(d.groupes > 0 ? "WARN" : "OK", "032 doublons (org_id, idempotency_key)",
        `${d.groupes} groupe(s), ${d.lignes_a_mettre_en_quarantaine} ligne(s) dont la clé serait déplacée en quarantaine (aucune suppression, aucun crédit recalculé)`);
    }
    const sz = await one(`SELECT pg_size_pretty(pg_total_relation_size('public.ai_usage_logs')) AS s, (SELECT reltuples::bigint FROM pg_class WHERE oid='public.ai_usage_logs'::regclass) AS n`);
    add("INFO", "ai_usage_logs taille", `${sz.s}, ~${sz.n} lignes (durée du verrou SHARE si l'index doit être créé)`);
  } else add("INFO", "032 ai_usage_logs", "table absente : no-op");

  // 033 : sso_providers
  if (t.sso) {
    const p = await one(`SELECT is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='sso_providers' AND column_name='provider'`);
    add("INFO", "033 sso_providers.provider", p.is_nullable === "NO" ? "NOT NULL : sera levé (données conservées)" : p.is_nullable === "YES" ? "déjà nullable (no-op)" : "colonne absente (no-op)");
  } else add("INFO", "033 sso_providers", "table absente : no-op");

  // 034 : unicité de l'e-mail propriétaire
  if (cols.has("owner_email") && cols.has("status")) {
    const idx = await one(`SELECT i.indisvalid AS valide FROM pg_index i WHERE i.indexrelid = to_regclass('public.organizations_owner_email_active_uniq')`);
    const d = await one(`SELECT count(*)::int AS groupes, COALESCE(max(n), 0)::int AS max_taille
                           FROM (SELECT count(*) AS n FROM organizations WHERE owner_email IS NOT NULL AND owner_email <> '' AND status IS DISTINCT FROM 'deleted'
                                  GROUP BY lower(owner_email) HAVING count(*) > 1) d`);
    const strict = await one(`SELECT count(*)::int AS groupes
                                FROM (SELECT 1 FROM organizations WHERE owner_email IS NOT NULL AND btrim(owner_email) <> '' AND status IS DISTINCT FROM 'deleted'
                                       GROUP BY lower(btrim(owner_email)) HAVING count(*) > 1) d`);
    const hors = await one(`SELECT count(*) FILTER (WHERE owner_email IS NULL OR owner_email = '')::int AS vides,
                                   count(*) FILTER (WHERE status = 'deleted')::int AS supprimees,
                                   count(*) FILTER (WHERE owner_email <> btrim(owner_email))::int AS avec_espaces,
                                   count(*)::int AS total FROM organizations`);
    if (idx.valide === true) add("OK", "034 index organizations_owner_email_active_uniq", "déjà présent et valide (no-op)");
    else {
      if (idx.valide === false) add("WARN", "034 index invalide", "un index INVALIDE existe : le runner le supprimera (DROP INDEX CONCURRENTLY) puis le recréera");
      add(d.groupes > 0 ? "BLOCK" : "OK", "034 doublons lower(owner_email)",
        d.groupes > 0 ? `${d.groupes} groupe(s) en doublon (plus grand : ${d.max_taille}) : l'index NE SERA PAS créé et migrate s'arrêtera. Lancer migrations/diagnostics/034_detect_duplicate_org_owner_email.sql et traiter à la main (jamais de suppression automatique)`
          : "aucun doublon : l'index peut être créé");
      if (strict.groupes > d.groupes) add("WARN", "034 doublons après trim", `${strict.groupes} groupe(s) en doublon si l'on ignore les espaces de bord (l'index, lui, ne les ignore pas) : à nettoyer côté application`);
    }
    add("INFO", "034 organisations hors index", `${hors.vides} sans e-mail propriétaire, ${hors.supprimees} supprimées, ${hors.avec_espaces} e-mail avec espaces, total ${hors.total}`);
    const sz = await one(`SELECT pg_size_pretty(pg_total_relation_size('public.organizations')) AS s, (SELECT reltuples::bigint FROM pg_class WHERE oid='public.organizations'::regclass) AS n`);
    add("INFO", "organizations taille", `${sz.s}, ~${sz.n} lignes (CREATE INDEX CONCURRENTLY : lectures et écritures non bloquées)`);
  }

  // activity_logs (info : traité par runRlsMigrationIfNeeded / PR RLS, pas par 029-034)
  if (t.al) {
    const a = await one(`SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
                                (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname='public' AND p.tablename='activity_logs') AS policies
                           FROM pg_class c WHERE c.oid = 'public.activity_logs'::regclass`);
    add("INFO", "activity_logs RLS (hors 029-034)", `rls=${a.rls} force=${a.force} politiques=${a.policies} (poser les politiques relève de runRlsMigrationIfNeeded / PR RLS #636)`);
  }

  // Registre
  if (t.led) {
    const led = await q(`SELECT migration_id, checksum FROM schema_migrations`);
    const byId = new Map(led.map((r) => [r.migration_id, r.checksum]));
    for (const [id, file] of MIGRATIONS) {
      const sum = createHash("sha256").update(readFileSync(path.join(apiDir, "migrations", file), "utf8")).digest("hex");
      if (!byId.has(id)) add("INFO", `registre ${id.slice(10, 13)}`, "non appliquée");
      else if (byId.get(id) && byId.get(id) !== sum) add("BLOCK", `registre ${id.slice(10, 13)}`, "appliquée avec un CHECKSUM différent du fichier : fichier modifié après application (interdit)");
      else add("OK", `registre ${id.slice(10, 13)}`, "déjà appliquée, checksum conforme");
    }
    add("INFO", "schema_migrations", `${led.length} ligne(s) (hors reconcile : ${led.filter((r) => !r.migration_id.startsWith("reconcile-")).map((r) => r.migration_id).join(", ") || "aucune"})`);
  } else add("INFO", "schema_migrations", "table absente : créée par le runner");

  // Charge
  const lt = await one(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state <> 'idle' AND pid <> pg_backend_pid() AND xact_start < now() - interval '1 minute'`);
  add(lt.n > 0 ? "WARN" : "OK", "transactions longues (> 1 min)", `${lt.n} : une transaction longue retarde CREATE INDEX CONCURRENTLY et peut faire échouer lock_timeout`);
} catch (err) {
  console.error(`Erreur technique : ${err.message}`);
  process.exit(1);
} finally {
  await client.end().catch(() => undefined);
}

const blocking = rows.filter((r) => r.niveau === "BLOCK");
if (asJson) {
  console.log(JSON.stringify({ go: blocking.length === 0, controles: rows }, null, 2));
} else {
  console.log("=".repeat(78));
  console.log("FlowPoint — pré-contrôle des migrations de réconciliation 029-034 (LECTURE SEULE)");
  console.log("=".repeat(78));
  for (const r of rows) console.log(`[${r.niveau.padEnd(5)}] ${r.controle.padEnd(44)} ${r.detail}`);
  console.log("-".repeat(78));
  console.log(blocking.length === 0 ? "RESULTAT : GO — aucun point bloquant." : `RESULTAT : NO-GO — ${blocking.length} point(s) bloquant(s). Ne rien appliquer.`);
  console.log("Rappel : sauvegarde (pg_dump / point de restauration Supabase) AVANT application ; fenêtre de faible trafic.");
}
process.exit(blocking.length === 0 ? 0 : 2);
