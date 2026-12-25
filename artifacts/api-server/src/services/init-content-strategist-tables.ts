import { pool } from "@workspace/db";
import { logger } from "../lib/logger.js";

/**
 * AI Content Strategist (add-on aiContentStrategist) : strategies de contenu generees
 * par IA a partir des donnees reelles de l'organisation, persistees par organisation.
 *
 * Additif et idempotent : CREATE ... IF NOT EXISTS, aucun DROP de donnees, pas de FK sur
 * org_id. RLS tenant_* identique a applyTenantRls de init-data-tables.ts (sans FORCE).
 */
export async function initContentStrategistTables(): Promise<void> {
  const client = await pool.connect();
  const run = (sql: string) => client.query(sql);
  try {
    await run(`
      CREATE TABLE IF NOT EXISTS content_strategies (
        id          TEXT PRIMARY KEY,
        org_id      TEXT NOT NULL DEFAULT 'default',
        summary     TEXT NOT NULL DEFAULT '',
        topics      JSONB NOT NULL DEFAULT '[]'::jsonb,
        evidence    JSONB NOT NULL DEFAULT '{}'::jsonb,
        provider    TEXT,
        model       TEXT,
        created_by  TEXT,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await run(`CREATE INDEX IF NOT EXISTS content_strategies_org_created_idx ON content_strategies (org_id, created_at DESC, id DESC)`);

    const GUC = `current_setting('app.current_org_id', true)`;
    await run(`ALTER TABLE "content_strategies" ENABLE ROW LEVEL SECURITY`);
    for (const [op, cmd] of [
      ["select", `FOR SELECT USING     (COALESCE(org_id,'default') = ${GUC})`],
      ["insert", `FOR INSERT WITH CHECK (COALESCE(org_id,'default') = ${GUC})`],
      ["update", `FOR UPDATE USING     (COALESCE(org_id,'default') = ${GUC})`],
      ["delete", `FOR DELETE USING     (COALESCE(org_id,'default') = ${GUC})`],
    ] as [string, string][]) {
      await run(`DROP   POLICY IF EXISTS "tenant_${op}" ON "content_strategies"`);
      await run(`CREATE POLICY           "tenant_${op}" ON "content_strategies" ${cmd}`);
    }
    await run(`GRANT SELECT, INSERT, UPDATE, DELETE ON content_strategies TO app_user`).catch(() => undefined);
  } catch (err) {
    logger.error({ err }, "[init-content-strategist-tables] failed");
    throw err;
  } finally {
    client.release();
  }
}
