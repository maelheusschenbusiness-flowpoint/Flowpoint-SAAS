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
 * idempotente (CREATE ... IF NOT EXISTS, policies reposees), jamais de DROP
 * de table ni de suppression de ligne, rejouee a chaque demarrage et par migrate.
 */
export interface GscOAuthSchemaClient {
  query(sql: string): Promise<unknown>;
}

const GUC = `current_setting('app.current_org_id', true)`;

async function applyTenantPolicies(client: GscOAuthSchemaClient, table: string): Promise<void> {
  await client.query(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY`);
  const policies: ReadonlyArray<readonly [string, string]> = [
    ["select", `FOR SELECT USING     (COALESCE(org_id,'default') = ${GUC})`],
    ["insert", `FOR INSERT WITH CHECK (COALESCE(org_id,'default') = ${GUC})`],
    ["update", `FOR UPDATE USING     (COALESCE(org_id,'default') = ${GUC})`],
    ["delete", `FOR DELETE USING     (COALESCE(org_id,'default') = ${GUC})`],
  ];
  for (const [op, cmd] of policies) {
    await client.query(`DROP POLICY IF EXISTS "tenant_${op}" ON "${table}"`);
    await client.query(`CREATE POLICY "tenant_${op}" ON "${table}" ${cmd}`);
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
  await applyTenantPolicies(client, "gsc_oauth_states");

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
  await applyTenantPolicies(client, "gsc_oauth_tokens");
}
