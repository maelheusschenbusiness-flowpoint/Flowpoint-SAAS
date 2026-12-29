/**
 * Politique RLS de lecture sur `users` pour le role `app_user`.
 *
 * POURQUOI
 *
 * `users` n'a de politique que pour le role `authenticated` (Supabase). Des que
 * `app_user` devient utilisable, toute lecture de `users` faite dans `withOrgDb`
 * / `req.orgDb` renvoie ZERO ligne. Sites concernes (routes/team.ts) :
 *   - `ACTIVE_NON_OWNER_MEMBERS_COUNT_SQL` (decompte des sieges) : la jointure
 *     `LEFT JOIN users` ne trouve plus l'utilisateur proprietaire -> le
 *     proprietaire peut etre compte DEUX fois (sieges sous-estimes) ;
 *   - `GET /team` : proprietaire synthetique sans prenom/nom ni user_id ;
 *   - `PATCH /team/:id` : `ownerUserId` nul -> la garde « le proprietaire ne
 *     peut pas etre modifie » ne reconnait plus que l'e-mail (garde affaiblie).
 *
 * CE QUE FAIT LA POLITIQUE
 *
 * Lecture seule pour `app_user`, limitee aux utilisateurs rattaches a
 * l'organisation courante (`app.current_org_id`) : son proprietaire
 * (`organizations.owner_email`) et ses membres (`team_members.user_id`). Les
 * sous-requetes sont elles-memes soumises a la RLS (propre organisation
 * seulement). Aucune ecriture : les INSERT/UPDATE de `users` passent par `pool`
 * (connexion privilegiee). Sans contexte d'organisation : 0 ligne.
 *
 * Idempotent, sans effet si `app_user` ou `users` est absent. N'accorde AUCUN
 * droit de changement de role.
 */
import type { Pool } from "pg";

export const USERS_POLICY_NAME = "tenant_select_org_users";

export async function ensureUsersTenantPolicy(db: Pick<Pool, "query">): Promise<"created" | "exists" | "skipped"> {
  const prereq = await db.query<{ ok: boolean; has_policy: boolean }>(
    `SELECT (to_regclass('public.users') IS NOT NULL
             AND to_regclass('public.organizations') IS NOT NULL
             AND to_regclass('public.team_members') IS NOT NULL
             AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user')) AS ok,
            EXISTS (SELECT 1 FROM pg_policies
                     WHERE schemaname = 'public' AND tablename = 'users'
                       AND policyname = $1) AS has_policy`,
    [USERS_POLICY_NAME],
  );
  const r = prereq.rows[0];
  if (!r?.ok) return "skipped";
  if (r.has_policy) return "exists";
  await db.query(
    `CREATE POLICY ${USERS_POLICY_NAME} ON public.users
       FOR SELECT TO app_user
       USING (
         EXISTS (SELECT 1 FROM public.organizations o
                  WHERE o.id::text = current_setting('app.current_org_id', true)
                    AND lower(o.owner_email) = lower(users.email))
         OR EXISTS (SELECT 1 FROM public.team_members tm
                     WHERE tm.org_id = current_setting('app.current_org_id', true)
                       AND tm.user_id = users.id::text)
       )`,
  );
  return "created";
}
