/**
 * Politique RLS de lecture sur `organizations` pour le role `app_user`.
 *
 * POURQUOI
 *
 * `organizations` a la RLS activee mais AUCUNE politique. Tant que l'application
 * tourne en « mode GUC seul » (connexion `postgres` qui contourne la RLS), ce
 * vide est invisible. Des que `app_user` devient utilisable (GRANT ... WITH SET
 * TRUE), toute lecture de `organizations` faite dans `withOrgDb` / `req.orgDb`
 * renvoie ZERO ligne (refus par defaut). Consequences mesurees dans le code :
 *
 *   - middlewares/rateLimiter.ts `getPlanForOrg` : ligne introuvable, repli sur
 *     `org_settings.plan` -> une organisation `ultra` est lue `standard`
 *     (cas reel en production : organisation 10000000-...-0002) ;
 *   - routes/seo.ts : adresse / ville de l'organisation absentes ;
 *   - routes/notifications.ts : sous-requete `organizations.created_at` nulle.
 *
 * CE QUE FAIT LA POLITIQUE
 *
 * Lecture seule, limitee a la propre ligne de l'organisation courante
 * (`id = app.current_org_id`), et uniquement pour `app_user`. Aucune ecriture :
 * les UPDATE de `organizations` passent par `pool` (connexion privilegiee).
 * Sans contexte d'organisation (GUC absent), `current_setting(..., true)` vaut
 * NULL : la comparaison est fausse, 0 ligne.
 *
 * Idempotent, sans effet si `app_user` est absent ou si la table n'existe pas.
 * N'accorde AUCUN droit de changement de role (ce n'est pas le GRANT).
 */
import type { Pool } from "pg";

export const ORGANIZATIONS_POLICY_NAME = "tenant_select_own_org";

export async function ensureOrganizationsTenantPolicy(db: Pick<Pool, "query">): Promise<"created" | "exists" | "skipped"> {
  const prereq = await db.query<{ has_table: boolean; has_role: boolean; has_policy: boolean }>(
    `SELECT to_regclass('public.organizations') IS NOT NULL AS has_table,
            EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') AS has_role,
            EXISTS (SELECT 1 FROM pg_policies
                     WHERE schemaname = 'public' AND tablename = 'organizations'
                       AND policyname = $1) AS has_policy`,
    [ORGANIZATIONS_POLICY_NAME],
  );
  const r = prereq.rows[0];
  if (!r?.has_table || !r.has_role) return "skipped";
  if (r.has_policy) return "exists";
  await db.query(
    `CREATE POLICY ${ORGANIZATIONS_POLICY_NAME} ON public.organizations
       FOR SELECT TO app_user
       USING (id::text = current_setting('app.current_org_id', true))`,
  );
  return "created";
}
