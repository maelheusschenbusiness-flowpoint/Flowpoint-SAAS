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

  it("est idempotente et conserve les lignes existantes", async () => {
    await pool.query(
      `INSERT INTO gsc_oauth_states (state_hash, org_id, expires_at)
       VALUES ('h-synth','org-synth', NOW() + INTERVAL '10 minutes')`
    );
    await ensureGscOAuthSchema(pool);
    await ensureGscOAuthSchema(pool);
    const n = await pool.query(`SELECT COUNT(*)::int AS n FROM gsc_oauth_states WHERE state_hash='h-synth'`);
    expect(n.rows[0].n).toBe(1);
    expect(await state()).toEqual([
      { t: "gsc_oauth_states", rls: true, policies: 4 },
      { t: "gsc_oauth_tokens", rls: true, policies: 4 },
    ]);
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
