/**
 * Politiques RLS `tenant_*` sur `competitor_map_results` pour le role `app_user`.
 *
 * POURQUOI
 *
 * En production la table a la RLS activee mais AUCUNE politique (creee par le chemin d'auto-reparation
 * d'`init-data-tables`, sans `applyTenantRls`). Des que `app_user` devient utilisable, les routes
 * `routes/local-maps.ts` (liste / decouverte / ajout de concurrents) et `local-maps-service.ts`
 * (synthese du tableau de bord) migrees vers `withOrgDb` liraient ZERO ligne et refuseraient toute
 * ecriture.
 *
 * CE QUE FAIT LE MODULE
 *
 * Une politique par commande (SELECT / INSERT / UPDATE / DELETE), uniquement pour `app_user`, limitee a
 * l'organisation courante : `COALESCE(org_id::text,'default') = current_setting('app.current_org_id', true)`.
 * Sans contexte d'organisation le GUC est NULL : 0 ligne, ecriture refusee. Jamais `USING (true)`.
 *
 * Idempotent (ne cree que les politiques manquantes), sans effet si `app_user` ou la table est absent,
 * n'accorde AUCUN droit de changement de role.
 */
import type { Pool } from "pg";

export const COMPETITOR_MAP_RESULTS_POLICY_PREFIX = "tenant_";
const COMMANDS = ["SELECT", "INSERT", "UPDATE", "DELETE"] as const;
const ORG_EXPR = `COALESCE(org_id::text, 'default') = current_setting('app.current_org_id', true)`;

export async function ensureCompetitorMapResultsTenantPolicies(
  db: Pick<Pool, "query">,
): Promise<"created" | "exists" | "skipped"> {
  const prereq = await db.query<{ ok: boolean; names: string[] | null }>(
    `SELECT (to_regclass('public.competitor_map_results') IS NOT NULL
             AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user')) AS ok,
            (SELECT array_agg(policyname::text) FROM pg_policies
              WHERE schemaname = 'public' AND tablename = 'competitor_map_results') AS names`,
  );
  const r = prereq.rows[0];
  if (!r?.ok) return "skipped";
  const existing = new Set(r.names ?? []);
  let created = false;
  for (const cmd of COMMANDS) {
    const name = `${COMPETITOR_MAP_RESULTS_POLICY_PREFIX}${cmd.toLowerCase()}`;
    if (existing.has(name)) continue;
    const clause = cmd === "INSERT" ? `WITH CHECK (${ORG_EXPR})`
      : cmd === "UPDATE" ? `USING (${ORG_EXPR}) WITH CHECK (${ORG_EXPR})`
      : `USING (${ORG_EXPR})`;
    await db.query(
      `CREATE POLICY ${name} ON public.competitor_map_results FOR ${cmd} TO app_user ${clause}`,
    );
    created = true;
  }
  return created ? "created" : "exists";
}
