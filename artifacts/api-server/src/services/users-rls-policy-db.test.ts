/**
 * Politique RLS `users` pour `app_user` — tests sur base REELLE.
 *
 * Reproduit le defaut : sous `app_user`, `users` (aucune politique pour ce role)
 * parait vide, donc les jointures `LEFT JOIN users` de routes/team.ts perdent
 * le proprietaire (decompte de sieges, garde « proprietaire non modifiable »).
 * Ignores si `app_user` n'est pas utilisable (meme convention que
 * organizations-rls-policy-db.test.ts).
 */
import { vi, describe, it, expect, beforeAll, afterAll } from "vitest";

vi.mock("@workspace/db", async (importOriginal) => importOriginal<typeof import("@workspace/db")>());
vi.mock("../lib/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() },
}));

import { pool, withOrgDb } from "@workspace/db";
import { ensureOrganizationsTenantPolicy } from "./init-organizations-rls-policy.js";
import { ensureUsersTenantPolicy, USERS_POLICY_NAME } from "./init-users-rls-policy.js";

const ORG_A = "0d5c0000-0000-4000-8000-0000000000b1";
const ORG_B = "0d5c0000-0000-4000-8000-0000000000b2";
const U_OWNER_A = "0d5c0000-0000-4000-8000-0000000000c1";
const U_MEMBER_A = "0d5c0000-0000-4000-8000-0000000000c2";
const U_OWNER_B = "0d5c0000-0000-4000-8000-0000000000c3";
const U_OUTSIDER = "0d5c0000-0000-4000-8000-0000000000c4";

let roleUsable = false;
const dropPolicy = () => pool.query(`DROP POLICY IF EXISTS ${USERS_POLICY_NAME} ON public.users`);

beforeAll(async () => {
  const c = await pool.connect();
  try {
    const has = await c.query("SELECT 1 FROM pg_roles WHERE rolname = 'app_user'");
    if (has.rowCount === 0) await c.query("CREATE ROLE app_user NOLOGIN");
    await c.query(`CREATE TABLE IF NOT EXISTS users (
      id UUID NOT NULL PRIMARY KEY DEFAULT gen_random_uuid(), email TEXT NOT NULL UNIQUE,
      first_name TEXT, last_name TEXT)`);
    await c.query("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user");
    for (const t of ["users", "organizations", "team_members"]) await c.query(`ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY`);
    try { await c.query("SET ROLE app_user"); await c.query("RESET ROLE"); roleUsable = true; } catch { roleUsable = false; }
  } finally { c.release(); }
  if (!roleUsable) return;
  for (const [name, cmd] of [
    ["tenant_select", "FOR SELECT USING"], ["tenant_insert", "FOR INSERT WITH CHECK"],
    ["tenant_update", "FOR UPDATE USING"], ["tenant_delete", "FOR DELETE USING"],
  ] as const) {
    await pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='team_members' AND policyname='${name}') THEN
        CREATE POLICY ${name} ON public.team_members ${cmd} (COALESCE(org_id::text, 'default') = current_setting('app.current_org_id', true));
      END IF; END $$`);
  }
  await ensureOrganizationsTenantPolicy(pool);
  for (const [id, mail, oid] of [[ORG_A, "own-a@rls.test", U_OWNER_A], [ORG_B, "own-b@rls.test", U_OWNER_B]] as const) {
    await pool.query(
      `INSERT INTO organizations (id, name, slug, owner_user_id, owner_email, plan, status)
       VALUES ($1,$2,$3,$4,$5,'pro','active') ON CONFLICT (id) DO UPDATE SET owner_email = EXCLUDED.owner_email`,
      [id, `Org ${id.slice(-2)}`, `rls-usr-${id.slice(-2)}`, oid, mail]);
  }
  for (const [id, mail] of [[U_OWNER_A, "own-a@rls.test"], [U_MEMBER_A, "mem-a@rls.test"], [U_OWNER_B, "own-b@rls.test"], [U_OUTSIDER, "out@rls.test"]]) {
    await pool.query(`INSERT INTO users (id, email, first_name) VALUES ($1,$2,'X') ON CONFLICT (id) DO NOTHING`, [id, mail]);
  }
  await pool.query(`DELETE FROM team_members WHERE id = 'rls-usr-tm-1'`);
  await pool.query(
    `INSERT INTO team_members (id, org_id, email, role, status, user_id) VALUES ('rls-usr-tm-1',$1,'mem-a@rls.test','member','active',$2)`,
    [ORG_A, U_MEMBER_A]);
});

afterAll(async () => {
  await pool.query(`DELETE FROM team_members WHERE id = 'rls-usr-tm-1'`);
  await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [[U_OWNER_A, U_MEMBER_A, U_OWNER_B, U_OUTSIDER]]);
  await pool.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]);
  await dropPolicy();
});

// Meme jointure que routes/team.ts (PATCH /team/:id : garde proprietaire).
const OWNER_JOIN = `SELECT o.owner_email, u.id::text AS owner_user_id
   FROM organizations o LEFT JOIN users u ON LOWER(u.email) = LOWER(o.owner_email)
  WHERE o.id::text = $1 LIMIT 1`;

describe("users sous app_user", () => {
  it("SANS la politique : la jointure perd le proprietaire (defaut reproduit)", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    await dropPolicy();
    const r = await withOrgDb(ORG_A, (c) => c.query(OWNER_JOIN, [ORG_A]));
    expect(r.rows[0].owner_user_id).toBeNull();
    expect((await withOrgDb(ORG_A, (c) => c.query(`SELECT count(*)::int n FROM users`))).rows[0].n).toBe(0);
  });

  it("AVEC la politique : le proprietaire est retrouve", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    expect(await ensureUsersTenantPolicy(pool)).toBe("created");
    const r = await withOrgDb(ORG_A, (c) => c.query(OWNER_JOIN, [ORG_A]));
    expect(r.rows[0].owner_user_id).toBe(U_OWNER_A);
  });

  it("est idempotente", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    await ensureUsersTenantPolicy(pool);
    expect(await ensureUsersTenantPolicy(pool)).toBe("exists");
  });

  it("n'expose que proprietaire + membres de l'organisation courante (jamais un tiers ni une autre organisation)", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    await ensureUsersTenantPolicy(pool);
    const a = await withOrgDb(ORG_A, (c) => c.query(`SELECT id::text FROM users ORDER BY email`));
    expect(a.rows.map((r) => r.id).sort()).toEqual([U_OWNER_A, U_MEMBER_A].sort());
    const b = await withOrgDb(ORG_B, (c) => c.query(`SELECT id::text FROM users`));
    expect(b.rows.map((r) => r.id)).toEqual([U_OWNER_B]);
    // acces croise explicite par identifiant : refuse
    const cross = await withOrgDb(ORG_B, (c) => c.query(`SELECT 1 FROM users WHERE id = $1`, [U_MEMBER_A]));
    expect(cross.rowCount).toBe(0);
  });

  it("lecture seule sous app_user", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    await ensureUsersTenantPolicy(pool);
    const r = await withOrgDb(ORG_A, (c) => c.query(`UPDATE users SET first_name = 'HACK' WHERE id = $1`, [U_OWNER_A]));
    expect(r.rowCount).toBe(0);
    expect((await pool.query(`SELECT first_name FROM users WHERE id=$1`, [U_OWNER_A])).rows[0].first_name).toBe("X");
  });

  it("sans contexte d'organisation : 0 ligne ; la connexion privilegiee voit tout", async (ctx) => {
    if (!roleUsable) return ctx.skip();
    await ensureUsersTenantPolicy(pool);
    const c = await pool.connect();
    try {
      await c.query("BEGIN"); await c.query("SET LOCAL ROLE app_user");
      expect((await c.query(`SELECT count(*)::int n FROM users`)).rows[0].n).toBe(0);
      await c.query("ROLLBACK");
    } finally { c.release(); }
    const all = await pool.query(`SELECT count(*)::int n FROM users WHERE id = ANY($1::uuid[])`, [[U_OWNER_A, U_MEMBER_A, U_OWNER_B, U_OUTSIDER]]);
    expect(all.rows[0].n).toBe(4);
  });
});
