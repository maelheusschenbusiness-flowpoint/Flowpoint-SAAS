/**
 * Politiques RLS de `ai_usage_pending_writes` (file d'attente durable de la
 * comptabilite d'usage IA).
 *
 * DEFAUT CORRIGE
 *
 * La table etait creee a la volee (`ensureAiUsageOutboxTable`) avec une unique
 * politique `org_isolation USING (org_id = current_setting('app.org_id', true))`.
 * Or le contexte d'organisation de toute l'application est le GUC
 * `app.current_org_id` (pose par `withOrgDb`), jamais `app.org_id`. Sous le role
 * restreint `app_user`, cette politique est donc toujours fausse : un INSERT
 * (`enqueueAiUsageOutbox`) est refuse (« new row violates row-level security »),
 * et la compensation durable de la facturation IA est perdue au moment ou elle
 * serait necessaire. Tant que la migration RLS globale (`init-rls-migration`) n'a
 * pas redemarre, la table n'a aucune politique `tenant_*` correcte.
 *
 * CE QUE FAIT LE MODULE (idempotent, non destructif hors politique defectueuse)
 *   - supprime la politique `org_isolation` SI elle reference `app.org_id` ;
 *   - active la RLS ;
 *   - cree les 4 politiques `tenant_*` standard sur `app.current_org_id`
 *     (meme expression que `init-rls-migration`), sans `USING (true)` ;
 *   - sans contexte d'organisation, `current_setting(..., true)` est NULL : 0 ligne,
 *     ecriture refusee.
 * Le balayage multi-organisations du worker reste une connexion privilegiee.
 */
import type { Pool } from "pg";

export const AI_USAGE_PENDING_WRITES_TABLE = "ai_usage_pending_writes";

const ORG = `COALESCE(org_id::text, 'default')`;
const GUC = `current_setting('app.current_org_id', true)`;

const POLICIES: ReadonlyArray<readonly [string, string]> = [
  ["tenant_select", `FOR SELECT USING (${ORG} = ${GUC})`],
  ["tenant_insert", `FOR INSERT WITH CHECK (${ORG} = ${GUC})`],
  ["tenant_update", `FOR UPDATE USING (${ORG} = ${GUC})`],
  ["tenant_delete", `FOR DELETE USING (${ORG} = ${GUC})`],
];

export async function ensureAiUsagePendingWritesPolicies(
  db: Pick<Pool, "query">,
): Promise<"created" | "exists" | "skipped"> {
  const pre = await db.query<{ has_table: boolean; names: string[]; bad: boolean }>(
    `SELECT to_regclass('public.${AI_USAGE_PENDING_WRITES_TABLE}') IS NOT NULL AS has_table,
            COALESCE((SELECT array_agg(policyname::text) FROM pg_policies
                       WHERE schemaname = 'public' AND tablename = $1), '{}') AS names,
            EXISTS (SELECT 1 FROM pg_policies
                     WHERE schemaname = 'public' AND tablename = $1
                       AND policyname = 'org_isolation'
                       AND COALESCE(qual, with_check, '') LIKE '%app.org_id%') AS bad`,
    [AI_USAGE_PENDING_WRITES_TABLE],
  );
  const r = pre.rows[0];
  if (!r?.has_table) return "skipped";
  let changed = false;
  if (r.bad) {
    await db.query(`DROP POLICY IF EXISTS org_isolation ON public.${AI_USAGE_PENDING_WRITES_TABLE}`);
    changed = true;
  }
  await db.query(`ALTER TABLE public.${AI_USAGE_PENDING_WRITES_TABLE} ENABLE ROW LEVEL SECURITY`);
  const have = new Set(r.names ?? []);
  for (const [name, def] of POLICIES) {
    if (have.has(name)) continue;
    await db.query(`CREATE POLICY ${name} ON public.${AI_USAGE_PENDING_WRITES_TABLE} ${def}`);
    changed = true;
  }
  return changed ? "created" : "exists";
}
