#!/usr/bin/env node
/**
 * rls-coverage.mjs — audit de couverture RLS (LECTURE SEULE, rejouable).
 *
 * Usage :
 *   DATABASE_URL=postgresql://... node tools/rls-coverage.mjs [--json] [--table-only] [--strict]
 *
 * Sortie : tableau lisible + bloc JSON (--json : JSON seul). Code retour 1 avec
 * --strict si au moins un ecart existe. N'execute que des SELECT sur le catalogue
 * (pg_class, pg_policies, pg_attribute, has_table_privilege) : aucun effet de bord.
 *
 * Classification de chaque table du schema public :
 *   ORG_OK        org_id + RLS + 4 commandes (SELECT/INSERT/UPDATE/DELETE) couvertes par
 *                 une politique tenant sur app.current_org_id, aucune politique permissive
 *                 etrangere applicable a app_user.
 *   ORG_DEFECT    org_id mais couverture incomplete, GUC different, ou politique permissive
 *                 etrangere (ex. USING true) -> ecart.
 *   BACKEND_ONLY  RLS activee, aucune politique applicable a app_user ET table dans la liste
 *                 BACKEND_ONLY ci-dessous (deny-all voulu : acces par pool prive seulement).
 *   SPECIAL       politique non tenant volontaire et documentee (SPECIAL ci-dessous).
 *   GAP_NO_POLICY RLS activee, aucune politique, non listee BACKEND_ONLY -> ecart.
 *   GAP_NO_RLS    RLS desactivee -> ecart.
 *   GAP_NO_ORG    sans org_id, politique(s) presentes mais non tenant -> ecart.
 *
 * FORCE ROW LEVEL SECURITY : rapporte, non exige (app_user n'est pas proprietaire des
 * tables, donc la RLS s'applique a lui sans FORCE ; FORCE ne vise que le proprietaire).
 */
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { Client } = require("pg");

// Tables voulues en deny-all pour app_user : jamais touchees par une requete tenant
// (verifie empiriquement par la suite complete, cf. docs/RLS-COUVERTURE.md).
export const BACKEND_ONLY = new Set([
  "schema_migrations", "pending_signups", "magic_link_tokens", "my_table",
  "checkout_subscription_claims", "conversion_event_outbox", "sso_saml_cache",
  "funnel_events", "seller_financial_ledger", "sellers", "ai_usage_pending_writes", "checkout_post_tokens",
  "behavior_nonces", "inbound_webhook_deliveries",
]);
// Cas particuliers documentes. allowed = politiques non tenant voulues (ignorees comme
// "etrangeres") ; selectOnly = seule la lecture est exposee a app_user ; open = table sans
// scoping tenant dont l'acces ouvert a app_user est une decision a revoir (reste un ecart).
export const SPECIAL = {
  organizations: { note: "racine : SELECT limite a id = GUC (tenant_select_own_org), ecritures par pool prive", selectOnly: true, scopeCol: "id" },
  organization_members: { note: "scoping par organization_id, 4 politiques tenant" },
  agency_customer_portals: { note: "4 politiques tenant + lecture par jeton de portail (app.agency_portal_token_hash)", allowed: ["agency_portal_bearer_select"] },
  users: { note: "pas de org_id ; politique uniquement pour authenticated/anon ; lecture app_user limitee a la ligne du proprietaire de l org courante (users_select_org_owner)", none: true, allowed: ["users_select_org_owner", "tenant_select_org_users"] },
};

const GUC = "app.current_org_id";

/** Normalise une expression de politique pour la comparer au modele tenant. */
export function normalize(expr) {
  if (!expr) return "";
  return expr
    // forme « initplan » (SELECT current_setting(...) AS current_setting) : meme predicat, evalue une fois par requete.
    .replace(/\(\s*select\s+(current_setting\([^)]*\))\s+as\s+current_setting\s*\)/gi, "$1")
    .replace(/::text|::character varying|::varchar/gi, "")
    .replace(/\s+/g, "")
    .replace(/[()]/g, "")
    .replace(/coalesce(\w+),'default'/gi, "$1")
    .replace(/^organization_id=/i, "org_id=")
    .replace(/^id=/i, "org_id=")
    .toLowerCase();
}
const TENANT_NORMALIZED = `org_id=current_setting'${GUC}',true`.toLowerCase();
export function isTenantExpr(expr) {
  return normalize(expr) === TENANT_NORMALIZED;
}

const CMDS = ["SELECT", "INSERT", "UPDATE", "DELETE"];

export async function collect(client) {
  const tables = (await client.query(`
    SELECT c.oid, c.relname AS name, c.relkind, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
           pg_get_userbyid(c.relowner) AS owner,
           EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname IN ('org_id','organization_id')
                    AND a.attnum > 0 AND NOT a.attisdropped) AS has_org_id
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition
     ORDER BY c.relname`)).rows;
  const pols = (await client.query(`
    SELECT tablename, policyname, cmd, roles, qual, with_check, permissive
      FROM pg_policies WHERE schemaname = 'public'`)).rows;
  const roleOk = (await client.query(`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_user') AS e`)).rows[0].e;
  const privs = roleOk ? (await client.query(`
    SELECT c.relname AS name,
           has_table_privilege('app_user', c.oid, 'SELECT') AS s, has_table_privilege('app_user', c.oid, 'INSERT') AS i,
           has_table_privilege('app_user', c.oid, 'UPDATE') AS u, has_table_privilege('app_user', c.oid, 'DELETE') AS d
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname='public' AND c.relkind IN ('r','p') AND NOT c.relispartition`)).rows : [];
  const role = roleOk ? (await client.query(
    `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname='app_user'`)).rows[0] : null;
  return { tables, pols, privs, role, roleOk };
}

export function classify({ tables, pols, privs }) {
  const polBy = new Map();
  for (const p of pols) {
    if (!polBy.has(p.tablename)) polBy.set(p.tablename, []);
    polBy.get(p.tablename).push(p);
  }
  const privBy = new Map(privs.map((p) => [p.name, p]));
  return tables.map((t) => {
    const all = polBy.get(t.name) ?? [];
    // applicable a app_user : roles contient public ou app_user
    const app = all.filter((p) => p.roles.includes("public") || p.roles.includes("app_user"));
    const issues = [];
    const covered = {};
    for (const cmd of CMDS) {
      const mine = app.filter((p) => p.cmd === cmd || p.cmd === "ALL");
      const needUsing = cmd !== "INSERT";
      const needCheck = cmd === "INSERT" || cmd === "UPDATE";
      const ok = mine.some((p) => {
        const usingOk = !needUsing || isTenantExpr(p.qual);
        // UPDATE ou ALL sans WITH CHECK : Postgres reutilise USING comme WITH CHECK.
        const chk = p.with_check ?? (p.cmd === "ALL" || cmd === "UPDATE" ? p.qual : null);
        const checkOk = !needCheck || isTenantExpr(chk);
        return p.permissive === "PERMISSIVE" && usingOk && checkOk;
      });
      covered[cmd] = ok;
    }
    const sp = SPECIAL[t.name];
    const foreign = app.filter((p) => !(sp?.allowed ?? []).includes(p.policyname)).filter((p) => {
      const q = p.qual, w = p.with_check;
      return (q && !isTenantExpr(q)) || (w && !isTenantExpr(w)) || (!q && !w);
    }).map((p) => `${p.policyname}[${p.cmd}] USING=${p.qual ?? "-"} CHECK=${p.with_check ?? "-"}`);
    const pr = privBy.get(t.name) ?? {};
    let category;
    const cmdsNeeded = sp?.selectOnly ? ["SELECT"] : CMDS;
    if (BACKEND_ONLY.has(t.name) && CMDS.every((c) => !covered[c])) category = t.rls ? "BACKEND_ONLY" : "GAP_NO_RLS";
    else if (sp?.noRls) category = "SPECIAL";
    else if (sp?.none) category = (t.rls && app.every((p) => sp.allowed.includes(p.policyname))) ? "SPECIAL" : "GAP_NO_ORG";
    else if (!t.rls) category = "GAP_NO_RLS";
    else if (t.has_org_id || sp?.scopeCol) {
      const full = cmdsNeeded.every((c) => covered[c]);
      if (app.length === 0) {
        category = BACKEND_ONLY.has(t.name) ? "BACKEND_ONLY" : "ORG_DEFECT";
        if (category === "ORG_DEFECT") issues.push("org_id present mais aucune politique (deny-all)");
      } else if (full && foreign.length === 0) category = sp ? "SPECIAL" : "ORG_OK";
      else {
        category = "ORG_DEFECT";
        for (const c of cmdsNeeded) if (!covered[c]) issues.push(`commande ${c} non couverte par une politique tenant`);
        for (const f of foreign) issues.push(`politique non tenant : ${f}`);
      }
    } else if (app.length === 0) {
      category = BACKEND_ONLY.has(t.name) ? "BACKEND_ONLY" : "GAP_NO_POLICY";
    } else { category = "GAP_NO_ORG"; for (const f of foreign) issues.push(`politique non tenant : ${f}`); }
    if (category === "ORG_OK" || category === "ORG_DEFECT" || category === "SPECIAL") {
      // la RLS ne sert a rien si app_user n'a pas les droits : informatif
      const missing = (sp?.selectOnly ? ["s"] : ["s", "i", "u", "d"]).filter((k) => !pr[k]);
      if (missing.length) issues.push(`droits app_user manquants : ${missing.join(",")}`);
    }
    return {
      table: t.name, category, rls: t.rls, force: t.force, org_id: t.has_org_id, owner: t.owner,
      policies: all.length, covered, issues,
      privileges: { select: !!pr.s, insert: !!pr.i, update: !!pr.u, delete: !!pr.d },
    };
  });
}

export function summarize(rows, ctx) {
  const by = {};
  for (const r of rows) by[r.category] = (by[r.category] ?? 0) + 1;
  const gaps = rows.filter((r) => r.category.startsWith("GAP_") || r.category === "ORG_DEFECT");
  return {
    total_tables: rows.length,
    rls_enabled: rows.filter((r) => r.rls).length,
    rls_forced: rows.filter((r) => r.force).length,
    org_scoped: rows.filter((r) => r.org_id).length,
    covered_org_ok: by.ORG_OK ?? 0,
    backend_only_intentional: by.BACKEND_ONLY ?? 0,
    special: by.SPECIAL ?? 0,
    gaps: gaps.length,
    by_category: by,
    app_user: ctx.role ? { exists: true, superuser: ctx.role.rolsuper, bypassrls: ctx.role.rolbypassrls } : { exists: false },
    gap_list: gaps.map((g) => ({ table: g.table, category: g.category, issues: g.issues })),
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const url = process.env.DATABASE_URL;
  if (!url) { console.error("DATABASE_URL requis"); process.exit(2); }
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const ctx = await collect(client);
    await client.query("ROLLBACK");
    const rows = classify(ctx);
    const summary = summarize(rows, ctx);
    if (args.has("--json")) {
      process.stdout.write(JSON.stringify({ summary, tables: rows }, null, 2) + "\n");
    } else {
      const pad = (s, n) => String(s).padEnd(n);
      console.log(`${pad("table", 42)} ${pad("categorie", 14)} RLS FORCE ORG pol SIUD  ecarts`);
      for (const r of rows) {
        const siud = CMDS.map((c) => (r.covered[c] ? c[0] : "-")).join("");
        console.log(`${pad(r.table, 42)} ${pad(r.category, 14)} ${r.rls ? "o" : "N"}   ${r.force ? "o" : "-"}     ${r.org_id ? "o" : "-"}   ${pad(r.policies, 3)} ${siud}  ${r.issues.join(" ; ")}`);
      }
      console.log("\n" + JSON.stringify(summary, null, 2));
    }
    if (args.has("--strict") && summary.gaps > 0) process.exitCode = 1;
  } finally { await client.end(); }
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { console.error(e); process.exit(2); });
}
