/**
 * Politiques RLS SELECT/INSERT sur `activity_logs` pour le role `app_user`.
 *
 * POURQUOI
 *
 * `activity_logs` a la RLS activee ; en production elle n'a AUCUNE politique exploitable par `app_user`
 * (cf. docs/RLS-COUVERTURE). `services/store.ts` (`logActivity`, `getFilteredActivity`,
 * `getFilteredActivityPage`) lit et ecrit desormais ce journal sous `withOrgDb(orgId)` : sans politique, des que
 * `app_user` devient utilisable, le fil d'activite serait vide et chaque INSERT refuse.
 *
 * CE QUE FAIT LA MODIFICATION
 *
 * Pose, uniquement si AUCUNE politique equivalente n'existe deja, deux politiques minimales pour `app_user`,
 * limitees a l'organisation courante (`app.current_org_id`), meme formule que les politiques `tenant_*` :
 *   - SELECT : `COALESCE(org_id,'default') = GUC`
 *   - INSERT : `WITH CHECK (COALESCE(org_id,'default') = GUC)`
 * Ni UPDATE ni DELETE (le journal est en ajout seul pour l'application). Sans contexte d'organisation, 0 ligne
 * et INSERT refuse. Jamais `USING (true)`. Idempotent ; sans effet si `app_user` ou la table est absent.
 */
import type { Pool } from "pg";

export const ACTIVITY_SELECT_POLICY = "tenant_select_activity_logs";
export const ACTIVITY_INSERT_POLICY = "tenant_insert_activity_logs";

export async function ensureActivityLogsTenantPolicies(db: Pick<Pool, "query">): Promise<"created" | "exists" | "skipped"> {
  const prereq = await db.query<{ ok: boolean; sel: boolean; ins: boolean }>(
    `SELECT (to_regclass('public.activity_logs') IS NOT NULL
             AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user')) AS ok,
            EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='activity_logs'
                     AND (policyname = $1 OR (cmd IN ('SELECT','ALL') AND roles::text[] && ARRAY['public','app_user']))) AS sel,
            EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='activity_logs'
                     AND (policyname = $2 OR (cmd IN ('INSERT','ALL') AND roles::text[] && ARRAY['public','app_user']))) AS ins`,
    [ACTIVITY_SELECT_POLICY, ACTIVITY_INSERT_POLICY],
  );
  const r = prereq.rows[0];
  if (!r?.ok) return "skipped";
  let created = false;
  if (!r.sel) {
    await db.query(
      `CREATE POLICY ${ACTIVITY_SELECT_POLICY} ON public.activity_logs
         FOR SELECT TO app_user
         USING (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`,
    );
    created = true;
  }
  if (!r.ins) {
    await db.query(
      `CREATE POLICY ${ACTIVITY_INSERT_POLICY} ON public.activity_logs
         FOR INSERT TO app_user
         WITH CHECK (COALESCE(org_id,'default') = current_setting('app.current_org_id', true))`,
    );
    created = true;
  }
  return created ? "created" : "exists";
}
