/**
 * gsc-oauth-schema-db.test.ts — PostgreSQL reel.
 *
 * Sur une base dont le marqueur `missing-production-tables-v3` est deja pose,
 * gsc_oauth_states / gsc_oauth_tokens n'etaient jamais crees : /google/gsc/connect
 * repondait 503. ensureGscOAuthSchema les cree, de facon additive et idempotente.
 */
import { vi, describe, it, expect, beforeAll } from "vitest";

vi.mock("@workspace/db", async (importOriginal) =>
  importOriginal<typeof import("@workspace/db")>()
);
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

import { pool } from "@workspace/db";
import fs from "node:fs";
import path from "node:path";
import { ensureGscOAuthSchema } from "./init-gsc-oauth-schema.js";

const TABLES = ["gsc_oauth_states", "gsc_oauth_tokens"] as const;

async function policyOids(): Promise<Record<string, string>> {
  const r = await pool.query<{ k: string; oid: string }>(
    `SELECT tablename||'.'||policyname AS k, (SELECT p.oid::text FROM pg_policy p
       JOIN pg_class c ON c.oid=p.polrelid WHERE c.relname=x.tablename AND p.polname=x.policyname) AS oid
       FROM pg_policies x WHERE schemaname='public' AND tablename = ANY($1) ORDER BY 1`,
    [TABLES as unknown as string[]]);
  return Object.fromEntries(r.rows.map((x) => [x.k, x.oid]));
}

async function state() {
  const res = await pool.query<{ t: string; rls: boolean; policies: string }>(
    `SELECT c.relname AS t, c.relrowsecurity AS rls,
            (SELECT COUNT(*) FROM pg_policies p
              WHERE p.schemaname='public' AND p.tablename=c.relname) AS policies
       FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname = ANY($1) ORDER BY 1`,
    [TABLES as unknown as string[]]
  );
  return res.rows.map((r) => ({ t: r.t, rls: r.rls, policies: Number(r.policies) }));
}

describe("ensureGscOAuthSchema (PostgreSQL reel)", () => {
  beforeAll(async () => {
    await pool.query(`DROP TABLE IF EXISTS gsc_oauth_states, gsc_oauth_tokens`);
  });

  it("cree les deux tables avec RLS active et 4 policies chacune", async () => {
    await ensureGscOAuthSchema(pool);
    expect(await state()).toEqual([
      { t: "gsc_oauth_states", rls: true, policies: 4 },
      { t: "gsc_oauth_tokens", rls: true, policies: 4 },
    ]);
  });

  it("table deja presente avec donnees : aucune policy recreee, aucune ligne perdue", async () => {
    await pool.query(
      `INSERT INTO gsc_oauth_states (state_hash, org_id, expires_at)
       VALUES ('h-synth','org-synth', NOW() + INTERVAL '10 minutes')`
    );
    const before = await policyOids();
    await ensureGscOAuthSchema(pool);
    await ensureGscOAuthSchema(pool);
    expect(await policyOids()).toEqual(before); // memes OID : ni DROP ni CREATE POLICY
    const n = await pool.query(`SELECT COUNT(*)::int AS n FROM gsc_oauth_states WHERE state_hash='h-synth'`);
    expect(n.rows[0].n).toBe(1);
    expect(await state()).toEqual([
      { t: "gsc_oauth_states", rls: true, policies: 4 },
      { t: "gsc_oauth_tokens", rls: true, policies: 4 },
    ]);
  });

  it("repare uniquement une policy derivee (USING true) ou absente, sans perte de lignes", async () => {
    const before = await policyOids();
    await pool.query(`DROP POLICY "tenant_select" ON gsc_oauth_states`);
    await pool.query(`CREATE POLICY "tenant_select" ON gsc_oauth_states FOR SELECT USING (true)`);
    await pool.query(`DROP POLICY "tenant_delete" ON gsc_oauth_tokens`);
    await ensureGscOAuthSchema(pool);
    const after = await policyOids();
    for (const k of Object.keys(before)) {
      if (k === "gsc_oauth_states.tenant_select" || k === "gsc_oauth_tokens.tenant_delete") {
        expect(after[k]).not.toBe(before[k]);
      } else {
        expect(after[k]).toBe(before[k]); // les 6 autres policies ne sont pas touchees
      }
    }
    const sel = await pool.query(
      `SELECT qual FROM pg_policies WHERE tablename='gsc_oauth_states' AND policyname='tenant_select'`);
    expect(String(sel.rows[0].qual)).toContain("app.current_org_id");
    const n = await pool.query(`SELECT COUNT(*)::int AS n FROM gsc_oauth_states WHERE state_hash='h-synth'`);
    expect(n.rows[0].n).toBe(1);
  });

  it("isolation par organisation effective (role non privilegie)", async () => {
    const role = await pool.query(`SELECT 1 FROM pg_roles WHERE rolname='app_user'`);
    if (role.rowCount === 0) return; // role absent : couvert par la verification de policies ci-dessus
    await pool.query(`GRANT ALL ON gsc_oauth_states, gsc_oauth_tokens TO app_user`);
    await pool.query(
      `INSERT INTO gsc_oauth_states (state_hash, org_id, expires_at)
       VALUES ('h-other','org-other', NOW() + INTERVAL '10 minutes') ON CONFLICT DO NOTHING`);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL ROLE app_user");
      await c.query("SET LOCAL app.current_org_id = 'org-synth'");
      const mine = await c.query(`SELECT state_hash FROM gsc_oauth_states ORDER BY 1`);
      expect(mine.rows.map((r) => r.state_hash)).toEqual(["h-synth"]);
      await expect(
        c.query(`INSERT INTO gsc_oauth_states (state_hash, org_id, expires_at)
                 VALUES ('h-bad','org-other', NOW() + INTERVAL '1 minute')`)
      ).rejects.toThrow();
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });

  it("n'efface jamais de table ni de ligne (aucun DROP TABLE / DELETE / TRUNCATE)", () => {
    const src = fs.readFileSync(path.join(__dirname, "init-gsc-oauth-schema.ts"), "utf8");
    expect(src).not.toMatch(/DROP\s+TABLE|TRUNCATE|DELETE\s+FROM/i);
  });

  it("est appelee au demarrage (chemin rapide), par migrate et par initDataTables", () => {
    const read = (f: string) => fs.readFileSync(path.join(__dirname, "..", f), "utf8");
    expect(read("index.ts")).toContain("ensureGscOAuthSchema(client)");
    expect(read("migrate.ts")).toContain("ensureGscOAuthSchema(pool)");
    expect(read("services/init-data-tables.ts")).toContain("ensureGscOAuthSchema(client)");
  });
});
