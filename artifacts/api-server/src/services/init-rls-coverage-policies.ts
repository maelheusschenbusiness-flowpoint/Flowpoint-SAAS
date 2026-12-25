/**
 * Complements de couverture RLS pour `app_user` (defense en profondeur).
 *
 * POURQUOI
 *
 * L'audit `tools/rls-coverage.mjs` (docs/RLS-COUVERTURE.md) releve des tables dont la
 * couverture pour `app_user` est absente ou incomplete. Aujourd'hui l'application se
 * connecte avec un role BYPASSRLS : aucun effet visible. Des que `app_user` est utilise
 * (withOrgDb / req.orgDb), toute lecture/ecriture de ces tables via ce chemin serait
 * refusee (0 ligne ou 42501) ou, pire, ouverte a toutes les organisations.
 *
 * CE QUE FAIT CE MODULE (idempotent, minimal, jamais `USING (true)`) :
 *   1. commande manquante uniquement : cree la politique tenant `tenant_<cmd>` pour les
 *      commandes SELECT/INSERT/UPDATE/DELETE sans AUCUNE politique sur les tables listees ;
 *   2. crm_field_mappings, behavior_site_tokens : active la RLS (absente) puis applique 1 ;
 *   3. google_product_connections : remplace `tenant_insert WITH CHECK (true)` (insertion
 *      inter-organisations possible) par la verification tenant ;
 *   4. users : lecture limitee a la ligne du proprietaire de l'organisation courante
 *      (les jointures `users u ON u.email = organizations.owner_email` faites sous
 *      withOrgDb, ex. routes/team.ts, tombaient sur NULL) ; seulement si la RLS est active ;
 *   5. behavior_nonces, sso_saml_cache : RLS activee SANS politique (deny-all pour app_user ;
 *      acces uniquement par le pool prive) ;
 *   5b. sellers / seller_commissions : suppression des politiques `USING (true)` pour app_user
 *      (tables lues uniquement par le pool prive).
 *   6. usage_events, ai_recommendations, ai_usage_pending_writes : la politique testait un GUC
 *      `app.org_id` JAMAIS positionne (donc 0 ligne / ecriture refusee sous app_user : les
 *      compteurs de quota `usage_events` liraient 0). ALTER POLICY la realigne sur
 *      `app.current_org_id` ; les sources de creation sont corrigees aussi.
 *
 * Aucun droit de role n'est modifie. Chaque etape est isolee : une erreur n'empeche pas
 * les suivantes (l'appelant traite la fonction comme non fatale).
 */
import type { Pool } from "pg";

export const TENANT_EXPR = `COALESCE(org_id::text, 'default') = current_setting('app.current_org_id', true)`;
export const COMPLETE_TABLES = [
  "billing_events", "local_seo_ranking_history", "member_activity_days", "user_activity_days",
  "activity_logs", "competitor_map_results", "crm_field_mappings", "behavior_site_tokens",
] as const;
const ENABLE_RLS_THEN_POLICY = new Set<string>(["crm_field_mappings", "behavior_site_tokens"]);
const DENY_ALL_TABLES = ["behavior_nonces", "sso_saml_cache", "users"] as const;
const CMDS = ["SELECT", "INSERT", "UPDATE", "DELETE"] as const;
const CLAUSE: Record<(typeof CMDS)[number], string> = {
  SELECT: `FOR SELECT USING (${TENANT_EXPR})`,
  INSERT: `FOR INSERT WITH CHECK (${TENANT_EXPR})`,
  UPDATE: `FOR UPDATE USING (${TENANT_EXPR}) WITH CHECK (${TENANT_EXPR})`,
  DELETE: `FOR DELETE USING (${TENANT_EXPR})`,
};

type Db = Pick<Pool, "query">;
export type CoverageResult = { applied: string[]; skipped: string | null; errors: string[] };

async function tableState(db: Db, t: string) {
  const r = await db.query<{ rls: boolean; has_org: boolean }>(
    `SELECT c.relrowsecurity AS rls,
            EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped) AS has_org
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = $1 AND c.relkind IN ('r','p')`, [t]);
  return r.rows[0] ?? null;
}

export async function ensureRlsCoveragePolicies(db: Db): Promise<CoverageResult> {
  const out: CoverageResult = { applied: [], skipped: null, errors: [] };
  const role = await db.query(`SELECT 1 FROM pg_roles WHERE rolname = 'app_user'`);
  if (role.rowCount === 0) { out.skipped = "app_user absent"; return out; }
  const step = async (label: string, fn: () => Promise<void>) => {
    try { await fn(); } catch (e) { out.errors.push(`${label}: ${(e as Error).message}`); }
  };

  for (const t of COMPLETE_TABLES) {
    await step(t, async () => {
      const st = await tableState(db, t);
      if (!st || !st.has_org) return;
      if (!st.rls) {
        if (!ENABLE_RLS_THEN_POLICY.has(t)) return;
        await db.query(`ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY`);
        out.applied.push(`${t}: RLS activee`);
      }
      const pols = await db.query<{ cmd: string; policyname: string }>(
        `SELECT cmd, policyname FROM pg_policies WHERE schemaname='public' AND tablename=$1
            AND (roles @> ARRAY['public']::name[] OR roles @> ARRAY['app_user']::name[])`, [t]);
      for (const cmd of CMDS) {
        const covered = pols.rows.some((p) => p.cmd === cmd || p.cmd === "ALL");
        const name = `tenant_${cmd.toLowerCase()}`;
        if (covered || pols.rows.some((p) => p.policyname === name)) continue;
        await db.query(`CREATE POLICY ${name} ON public.${t} ${CLAUSE[cmd]}`);
        out.applied.push(`${t}: ${name}`);
      }
    });
  }

  await step("google_product_connections", async () => {
    const r = await db.query(
      `SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='google_product_connections'
          AND policyname='tenant_insert' AND cmd='INSERT' AND with_check='true'`);
    if (!r.rowCount) return;
    await db.query(`DROP POLICY tenant_insert ON public.google_product_connections`);
    await db.query(`CREATE POLICY tenant_insert ON public.google_product_connections ${CLAUSE.INSERT}`);
    out.applied.push("google_product_connections: tenant_insert resserree");
  });

  for (const t of DENY_ALL_TABLES) {
    await step(t, async () => {
      const st = await tableState(db, t);
      if (!st || st.rls) return;
      await db.query(`ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY`);
      out.applied.push(`${t}: RLS activee (deny-all app_user)`);
    });
  }

  await step("users", async () => {
    const st = await tableState(db, "users");
    const org = await tableState(db, "organizations");
    if (!st || !st.rls || !org) return;
    const ex = await db.query(`SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='users' AND policyname='users_select_org_owner'`);
    if (ex.rowCount) return;
    await db.query(
      `CREATE POLICY users_select_org_owner ON public.users FOR SELECT TO app_user
         USING (lower(email) = lower((SELECT o.owner_email FROM public.organizations o
                                       WHERE o.id::text = current_setting('app.current_org_id', true))))`);
    out.applied.push("users: users_select_org_owner");
  });

  // Moindre privilege : politiques `USING (true)` accordees a app_user sur les tables vendeurs
  // (acces uniquement par le pool prive : admin, webhooks Stripe, attribution).
  await step("sellers", async () => {
    for (const [t, p] of [["sellers", "sellers_app_user_all"], ["seller_commissions", "seller_commissions_app_user_all"]] as const) {
      const r = await db.query(`SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename=$1 AND policyname=$2`, [t, p]);
      if (!r.rowCount) continue;
      await db.query(`DROP POLICY ${p} ON public.${t}`);
      out.applied.push(`${t}: ${p} supprimee (USING true)`);
    }
  });

  // GUC errone `app.org_id` (jamais positionne) : la politique n'autorise jamais rien sous
  // app_user. ALTER POLICY (idempotent) la realigne sur app.current_org_id.
  await step("guc-app-org-id", async () => {
    const r = await db.query<{ tablename: string; policyname: string; with_check: string | null }>(
      `SELECT tablename, policyname, with_check FROM pg_policies
        WHERE schemaname='public' AND qual ILIKE '%app.org_id%'
          AND (tablename, policyname) IN (('usage_events','usage_events_org_isolation'),
               ('ai_recommendations','ai_recommendations_org_isolation'),('ai_usage_pending_writes','org_isolation'))`);
    for (const p of r.rows) {
      await db.query(`ALTER POLICY ${p.policyname} ON public.${p.tablename} USING (${TENANT_EXPR})` +
        (p.with_check ? ` WITH CHECK (${TENANT_EXPR})` : ""));
      out.applied.push(`${p.tablename}: ${p.policyname} realignee sur app.current_org_id`);
    }
  });

  return out;
}
