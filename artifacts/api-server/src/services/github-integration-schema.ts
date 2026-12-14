/**
 * Schéma de l'intégration GitHub — source unique, utilisée au démarrage
 * (init-data-tables.ts) ET par les tests PostgreSQL réels.
 * Idempotent : peut être rejoué à chaque démarrage.
 */
export const GITHUB_INTEGRATION_STATEMENTS: readonly string[] = [
  // Table des connexions (identique au bloc historique ; sans effet si elle existe déjà).
  `CREATE TABLE IF NOT EXISTS github_connections (
     id             BIGSERIAL   PRIMARY KEY,
     org_id         TEXT        NOT NULL UNIQUE DEFAULT 'default',
     github_user_id BIGINT      NOT NULL DEFAULT 0,
     login          TEXT,
     name           TEXT,
     email          TEXT,
     avatar_url     TEXT,
     access_token   TEXT,
     scope          TEXT,
     connected_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at     TIMESTAMPTZ
   )`,
  // Jetons chiffrés (AES-256-GCM) + statut de reconnexion (jeton invalide / révoqué).
  `ALTER TABLE github_connections ADD COLUMN IF NOT EXISTS token_status TEXT NOT NULL DEFAULT 'active'`,
  `ALTER TABLE github_connections ADD COLUMN IF NOT EXISTS token_checked_at TIMESTAMPTZ`,
  // States OAuth de l'intégration (hash SHA-256, usage unique, 10 min, lié org + utilisateur).
  `CREATE TABLE IF NOT EXISTS github_oauth_states (
     state_hash TEXT PRIMARY KEY,
     org_id     TEXT NOT NULL,
     user_id    TEXT,
     expires_at TIMESTAMPTZ NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE INDEX IF NOT EXISTS github_oauth_states_expires_idx ON github_oauth_states(expires_at)`,
  // RLS tenant : mêmes policies que les autres tables scopées par org_id.
  `ALTER TABLE github_oauth_states ENABLE ROW LEVEL SECURITY`,
  ...(["select", "insert", "update", "delete"] as const).flatMap((op) => {
    const guc = `current_setting('app.current_org_id', true)`;
    const cmd = {
      select: `FOR SELECT USING     (COALESCE(org_id,'default') = ${guc})`,
      insert: `FOR INSERT WITH CHECK (COALESCE(org_id,'default') = ${guc})`,
      update: `FOR UPDATE USING     (COALESCE(org_id,'default') = ${guc})`,
      delete: `FOR DELETE USING     (COALESCE(org_id,'default') = ${guc})`,
    }[op];
    return [
      `DROP POLICY IF EXISTS "tenant_${op}" ON "github_oauth_states"`,
      `CREATE POLICY "tenant_${op}" ON "github_oauth_states" ${cmd}`,
    ];
  }),
];
