/**
 * Non-régression (constaté sur Supabase TEST) : le schéma de l'intégration GitHub avait été
 * placé dans le bloc `missing-production-tables-v3`, jamais rejoué sur une base déjà migrée.
 * Ici : base marquée « v3 appliquée », tables/colonnes retirées → initDataTables() doit les recréer.
 */
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

import { pool } from "@workspace/db";
import { initDataTables } from "./init-data-tables.js";

let dbOk = false;
beforeAll(async () => { try { await pool.query("SELECT 1"); dbOk = true; } catch { dbOk = false; } });

describe("schéma GitHub : exécuté à chaque démarrage", () => {
  it("l'appel précède le bloc conditionnel v3", () => {
    const src = readFileSync(new URL("./init-data-tables.ts", import.meta.url), "utf8");
    const call = src.indexOf("for (const stmt of GITHUB_INTEGRATION_STATEMENTS)");
    expect(call).toBeGreaterThan(0);
    expect(call).toBeLessThan(src.indexOf('hasMigration("missing-production-tables-v3")'));
  });

  it("recrée table, colonnes et policies sur une base déjà migrée", async () => {
    if (!dbOk) return;
    await initDataTables(); // base propre + enregistrement de la migration v3
    await pool.query(`INSERT INTO schema_migrations (migration_id) VALUES ('missing-production-tables-v3') ON CONFLICT DO NOTHING`);
    await pool.query(`DROP TABLE IF EXISTS github_oauth_states`);
    await pool.query(`ALTER TABLE github_connections DROP COLUMN IF EXISTS token_status`);
    await pool.query(`ALTER TABLE github_connections DROP COLUMN IF EXISTS token_checked_at`);

    await initDataTables();
    await initDataTables(); // rejouable

    const cols = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='github_connections'`);
    expect(cols.rows.map(r => r.column_name)).toEqual(expect.arrayContaining(["token_status", "token_checked_at"]));
    const t = await pool.query<{ rowsecurity: boolean }>(`SELECT rowsecurity FROM pg_tables WHERE schemaname='public' AND tablename='github_oauth_states'`);
    expect(t.rows[0]?.rowsecurity).toBe(true);
    const pol = await pool.query<{ policyname: string }>(`SELECT policyname FROM pg_policies WHERE tablename='github_oauth_states'`);
    expect(pol.rows.map(r => r.policyname).sort()).toEqual(["tenant_delete", "tenant_insert", "tenant_select", "tenant_update"]);
  }, 120_000);
});
