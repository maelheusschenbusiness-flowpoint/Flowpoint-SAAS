/**
 * Schema OAuth de Google Search Console (gsc_oauth_states, gsc_oauth_tokens).
 *
 * Ces tables n'etaient creees que dans le bloc `missing-production-tables-v3`
 * de initDataTables(), protege par un marqueur schema_migrations. Sur une base
 * dont le marqueur est deja pose (TEST : 2026-10-18) le bloc n'est jamais
 * rejoue, ni au demarrage (chemin rapide) ni par migrate.mjs : les tables
 * n'existent pas et GET /api/google/gsc/connect repond 503.
 *
 * Meme reparation que ensureGbpPerformanceSettingsSchema : additive,
 * idempotente (CREATE ... IF NOT EXISTS ; RLS et policies verifiees, reparees
 * seulement si absentes ou non conformes), jamais de DROP de table ni de
 * suppression de ligne, rejouee a chaque demarrage et par migrate.
 */
export interface GscOAuthSchemaClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

const GUC = `current_setting('app.current_org_id', true)`;
const OPS = ["select", "insert", "update", "delete"] as const;
type Op = (typeof OPS)[number];

/** Commande attendue par operation (pg_policies.cmd) et clause portant l'isolation. */
const POLICY_SPEC: Record<Op, { cmd: string; clause: string; using: boolean }> = {
  select: { cmd: "SELECT", clause: `FOR SELECT USING     (COALESCE(org_id,'default') = ${GUC})`, using: true },
  insert: { cmd: "INSERT", clause: `FOR INSERT WITH CHECK (COALESCE(org_id,'default') = ${GUC})`, using: false },
  update: { cmd: "UPDATE", clause: `FOR UPDATE USING     (COALESCE(org_id,'default') = ${GUC})`, using: true },
  delete: { cmd: "DELETE", clause: `FOR DELETE USING     (COALESCE(org_id,'default') = ${GUC})`, using: true },
};

/** Une policy est conforme si elle isole bien sur org_id via app.current_org_id. */
function isolates(expr: unknown): boolean {
  const t = typeof expr === "string" ? expr : "";
  return t.includes("org_id") && t.includes("app.current_org_id");
}

/**
 * Verifie RLS et les 4 policies tenant_* ; ne touche a rien si tout est conforme
 * (aucun DROP/CREATE POLICY a chaque demarrage). Ne repare que ce qui manque ou
 * derive : RLS desactivee, policy absente, mauvaise commande ou definition qui
 * n'isole pas sur org_id.
 */
async function ensureTenantPolicies(client: GscOAuthSchemaClient, table: string): Promise<void> {
  const rls = await client.query(
    `SELECT c.relrowsecurity AS on
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = $1`,
    [table],
  );
  if (rls.rows[0]?.["on"] !== true) {
    await client.query(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`);
  }

  const existing = await client.query(
    `SELECT policyname, cmd, qual, with_check
       FROM pg_policies WHERE schemaname = 'public' AND tablename = $1`,
    [table],
  );
  const byName = new Map(existing.rows.map((r) => [String(r["policyname"]), r]));

  for (const op of OPS) {
    const spec = POLICY_SPEC[op];
    const name = `tenant_${op}`;
    const cur = byName.get(name);
    const conform =
      !!cur && cur["cmd"] === spec.cmd && isolates(spec.using ? cur["qual"] : cur["with_check"]);
    if (conform) continue;
    if (cur) await client.query(`DROP POLICY "${name}" ON "${table}"`);
    await client.query(`CREATE POLICY "${name}" ON "${table}" ${spec.clause}`);
  }
}

export async function ensureGscOAuthSchema(client: GscOAuthSchemaClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS gsc_oauth_states (
      state_hash TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await client.query(
    `CREATE INDEX IF NOT EXISTS gsc_oauth_states_expiry_idx ON gsc_oauth_states(expires_at)`,
  );
  await ensureTenantPolicies(client, "gsc_oauth_states");

  await client.query(`
    CREATE TABLE IF NOT EXISTS gsc_oauth_tokens (
      org_id TEXT PRIMARY KEY,
      property_url TEXT NOT NULL,
      account_email TEXT NOT NULL,
      access_token TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await ensureTenantPolicies(client, "gsc_oauth_tokens");
}
